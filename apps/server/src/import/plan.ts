// The planning step of a run: what the import would do, field by field, from the staged copy and the workspace as it is.
// The dry run and the import run this same step on their own copy, so the report is what the import does.
//
// It reads the staging table in blocks of 500 and keeps no list of the objects: only the small lookups the mapping needs
// (people, teams, states, labels, one identifier per issue) and a count per kind. It writes only the report
// (`import_note`) and `import_run.summary`; the place it has reached is saved with each block, so a stopped run goes on.
import { importConnection, importItem, importRun } from '@torch/shared/db/schema';
import type { ImportCounts, ImportKind, ImportNote, StagedKind } from '@torch/shared/import-access';
import { IMPORT_KINDS } from '@torch/shared/import-access';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { loadHere, loadHereMembers, loadHereTeams, loadPeopleRefs } from './here.ts';
import { importedId } from './ids.ts';
import { ContextBuilder } from './map/context.ts';
import { computeExposure, type Exposure } from './map/exposure.ts';
import { mapItem } from './map/index.ts';
import type { MapContext, SourceItem } from './map/types.ts';
import { type Decision, decideObject } from './merge.ts';
import type { Phase, PhaseContext } from './phase.ts';

/** How many staged objects are read and planned at a time. */
export const BLOCK = 500;
/** The longest text a note keeps from a value of the source. */
export const NOTE_TEXT = 500;
/** The most people the summary lists by name; the rest are only counted. */
const SUMMARY_PEOPLE = 2000;

/** The order objects are planned in (the parents of what refers to them come first). */
const ORDER = [
  'team',
  'state',
  'label',
  'cycle',
  'project',
  'milestone',
  'project_update',
  'initiative',
  'document',
  'issue',
  'relation',
  'comment',
  'link',
  'view',
  'template',
] as const satisfies readonly ImportKind[];

/** The run ends on purpose: something blocks it (the report says what). Not an error of the program. */
export class PlanStop extends Error {
  readonly code: 'blocked';
  constructor() {
    super('blocked');
    this.code = 'blocked';
  }
}
Object.defineProperty(PlanStop.prototype, 'name', { value: 'PlanStop' });

type Counts = ImportCounts;
const emptyCounts = (): Counts =>
  Object.fromEntries(
    IMPORT_KINDS.map((kind) => [
      kind,
      { found: 0, create: 0, update: 0, same: 0, conflict: 0, skipped: 0 },
    ]),
  ) as Counts;

type PlanPosition = {
  /** Index in `ORDER` of the kind being planned; `ORDER.length` when done. */
  stage: number;
  afterSeq: number;
  started: boolean;
  counts: Counts;
  files: number;
  blockers: number;
  done: number;
};

export type PlanOptions = {
  blockSize?: number;
  /** Test code only: called with the number of objects of each block read. */
  onBlock?: (block: { kind: string; rows: number }) => void;
};

const short = (value: unknown): string | number | boolean | null => {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return text.length > NOTE_TEXT ? `${text.slice(0, NOTE_TEXT)}…` : text;
};

/** A note as it is stored: every text of the source in it cut at 500 characters. */
export function cutNote(note: ImportNote): ImportNote {
  const data: ImportNote['data'] = {};
  for (const [key, value] of Object.entries(note.data)) data[key] = short(value);
  const cut = (text: string | null): string | null =>
    text && text.length > NOTE_TEXT ? text.slice(0, NOTE_TEXT) : text;
  return { ...note, identifier: cut(note.identifier), url: cut(note.url), data };
}

function labelOf(
  kind: ImportKind,
  externalId: string,
  fields: Record<string, unknown>,
  ctx: MapContext,
): string {
  if (kind === 'issue') return ctx.issues.get(externalId)?.identifier ?? externalId;
  const f = fields as { name?: unknown; title?: unknown };
  const name =
    typeof f.name === 'string' ? f.name : typeof f.title === 'string' ? f.title : externalId;
  return name.slice(0, 120);
}

export function createPlanPhase(options: PlanOptions = {}): Phase {
  const blockSize = options.blockSize ?? BLOCK;

  return async function planPhase(pc: PhaseContext): Promise<void> {
    const { orm } = pc;
    const runId = pc.run.id;
    const workspaceId = pc.run.workspaceId;
    const saved = (pc.run.position as { plan?: PlanPosition }).plan;
    const position: PlanPosition = saved ?? {
      stage: 0,
      afterSeq: 0,
      started: false,
      counts: emptyCounts(),
      files: 0,
      blockers: 0,
      done: 0,
    };
    let total: number | null = null;
    const keep = (tx?: Parameters<PhaseContext['save']>[2]) =>
      pc.save({ ...pc.run.position, plan: position }, { done: position.done, total }, tx);

    // ---- the lookups: small kinds whole, issues by identifier only, comments only the ones that hang on no issue
    const [connection] = await orm
      .select({ keys: importConnection.orgUrlKeys })
      .from(importConnection)
      .where(eq(importConnection.id, pc.run.connectionId));
    const hereMembers = await loadHereMembers(orm, workspaceId);
    const known = new Set<string>();
    const builder = new ContextBuilder({
      workspaceId,
      now: pc.now(),
      options: pc.options,
      orgUrlKeys: connection?.keys ?? [],
      fileHosts: pc.http.fileHosts,
      hereMembers,
      refs: await loadPeopleRefs(orm, workspaceId),
      hereTeams: await loadHereTeams(orm, workspaceId),
      commentExists: (id) => known.has(id),
    });

    const readBlocks = async (
      kind: StagedKind,
      narrow: 'whole' | 'issue' | 'relation' | 'otherComment',
    ): Promise<void> => {
      let after = 0;
      for (;;) {
        const base = and(
          eq(importItem.runId, runId),
          eq(importItem.kind, kind),
          gt(importItem.seq, after),
        );
        if (narrow === 'issue') {
          const rows = await orm
            .select({
              seq: importItem.seq,
              externalId: importItem.externalId,
              team: importItem.teamExternalId,
              identifier: sql<string | null>`${importItem.payload} ->> 'identifier'`,
              previous: sql<string[] | null>`${importItem.payload} -> 'previousIdentifiers'`,
            })
            .from(importItem)
            .where(base)
            .orderBy(asc(importItem.seq))
            .limit(blockSize);
          if (rows.length === 0) return;
          for (const r of rows) {
            builder.addIssue({
              externalId: r.externalId,
              teamExternalId: r.team,
              parentExternalId: null,
              payload: {
                identifier: r.identifier,
                previousIdentifiers: r.previous ?? [],
                team: { id: r.team },
              },
            });
          }
          after = rows[rows.length - 1]?.seq ?? after;
          continue;
        }
        if (narrow === 'relation') {
          const rows = await orm
            .select({
              seq: importItem.seq,
              externalId: importItem.externalId,
              type: sql<string | null>`${importItem.payload} ->> 'type'`,
              a: sql<string | null>`${importItem.payload} -> 'issue' ->> 'id'`,
              b: sql<string | null>`${importItem.payload} -> 'relatedIssue' ->> 'id'`,
            })
            .from(importItem)
            .where(base)
            .orderBy(asc(importItem.seq))
            .limit(blockSize);
          if (rows.length === 0) return;
          for (const r of rows) {
            builder.add('relation', {
              externalId: r.externalId,
              teamExternalId: null,
              parentExternalId: null,
              payload: { type: r.type, issue: { id: r.a }, relatedIssue: { id: r.b } },
            });
          }
          after = rows[rows.length - 1]?.seq ?? after;
          continue;
        }
        const where =
          narrow === 'otherComment'
            ? and(
                base,
                sql`coalesce(jsonb_typeof(${importItem.payload} -> 'issue'), 'null') <> 'object'`,
                sql`coalesce(jsonb_typeof(${importItem.payload} #> '{documentContent,issue}'), 'null') <> 'object'`,
              )
            : base;
        const rows = await orm
          .select({
            seq: importItem.seq,
            externalId: importItem.externalId,
            team: importItem.teamExternalId,
            parent: importItem.parentExternalId,
            payload: importItem.payload,
          })
          .from(importItem)
          .where(where)
          .orderBy(asc(importItem.seq))
          .limit(blockSize);
        if (rows.length === 0) return;
        for (const r of rows) {
          builder.add(kind, {
            externalId: r.externalId,
            teamExternalId: r.team,
            parentExternalId: r.parent,
            payload: r.payload,
          });
        }
        after = rows[rows.length - 1]?.seq ?? after;
      }
    };

    for (const kind of [
      'user',
      'team',
      'membership',
      'state',
      'label',
      'cycle',
      'project',
      'milestone',
      'project_update',
      'initiative',
      'initiative_update',
      'initiative_project',
      'document',
    ] as const) {
      await readBlocks(kind, 'whole');
    }
    await readBlocks('issue', 'issue');
    await readBlocks('relation', 'relation');
    await readBlocks('comment', 'otherComment');
    const map = builder.finish();

    // ---- the report lines that need the whole picture: people, teams, who will see what
    const exposure: Exposure[] = computeExposure(
      [...map.teams.values()].filter((t) => !t.blocked),
      map.people,
      hereMembers,
    );
    const noteExposure = (): ImportNote[] =>
      exposure
        .filter((e) => e.extra.length > 0)
        .map((e) => ({
          code: 'exposure' as const,
          severity: pc.options.confirmExposure ? ('warning' as const) : ('blocker' as const),
          kind: 'team' as const,
          teamExternalId: e.teamExternalId,
          identifier: map.teams.get(e.teamExternalId)?.key ?? null,
          url: null,
          data: {
            count: e.extra.length,
            noAccount: e.extra.filter((x) => x.why === 'no_linear_account').length,
            cannotSee: e.extra.filter((x) => x.why === 'cannot_see_it_there').length,
          },
        }));

    total = await countStaged(orm, runId);
    const writeNotes = async (notes: ImportNote[], tx?: Parameters<PhaseContext['note']>[1]) => {
      const cut = notes.map(cutNote);
      position.blockers += cut.filter((n) => n.severity === 'blocker').length;
      await pc.note(cut, tx);
    };

    if (!position.started) {
      const people = [...map.people.values()];
      const counts = position.counts.user;
      counts.found = people.length;
      // A person or service member the import made at an earlier run is here already: nothing to create.
      const present = new Set(hereMembers.map((m) => m.id));
      counts.create = people.filter(
        (p) => (p.how === 'new' || p.how === 'service') && !present.has(p.memberId),
      ).length;
      counts.same = counts.found - counts.create;
      const start = [...map.peopleNotes, ...noteExposure()];
      await orm.transaction(async (tx) => {
        position.started = true;
        await writeNotes(start, tx);
        await keep(tx);
      });
    }

    // ---- the objects, block by block
    const policy = { conflicts: pc.options.conflicts };
    for (; position.stage < ORDER.length; position.stage++) {
      const kind = ORDER[position.stage] as (typeof ORDER)[number];
      const counts = position.counts[kind];
      for (;;) {
        if (pc.signal.aborted) return;
        const rows = await orm
          .select({
            seq: importItem.seq,
            externalId: importItem.externalId,
            team: importItem.teamExternalId,
            parent: importItem.parentExternalId,
            payload: importItem.payload,
          })
          .from(importItem)
          .where(
            and(
              eq(importItem.runId, runId),
              eq(importItem.kind, kind),
              gt(importItem.seq, position.afterSeq),
            ),
          )
          .orderBy(asc(importItem.seq))
          .limit(blockSize);
        if (rows.length === 0) break;
        options.onBlock?.({ kind, rows: rows.length });

        if (kind === 'comment') {
          known.clear();
          const parents = rows
            .map((r) => (r.payload as { parent?: { id?: string } | null }).parent?.id)
            .filter((p): p is string => !!p);
          if (parents.length > 0) {
            const found = await orm
              .select({ id: importItem.externalId })
              .from(importItem)
              .where(
                and(
                  eq(importItem.runId, runId),
                  eq(importItem.kind, 'comment'),
                  inArray(importItem.externalId, parents),
                ),
              );
            for (const f of found) known.add(f.id);
          }
        }

        const ids = rows.map((r) => importedId(workspaceId, kind, r.externalId));
        const here = await loadHere(orm, workspaceId, kind, ids);
        const notes: ImportNote[] = [];
        for (const row of rows) {
          const item: SourceItem = {
            externalId: row.externalId,
            teamExternalId: row.team,
            parentExternalId: row.parent,
            payload: row.payload,
          };
          counts.found++;
          const mapped = mapItem(kind, item, map);
          if (!mapped) continue;
          if ('skip' in mapped) {
            counts.skipped++;
            notes.push(mapped.skip);
            continue;
          }
          const hereEntry = here.get(mapped.id) ?? null;
          const decision: Decision = decideObject(
            mapped,
            hereEntry,
            hereEntry?.base ?? here.gone.get(mapped.id) ?? null,
            policy,
          );
          const identifier = labelOf(kind, row.externalId, mapped.fields, map);
          if (decision.op === 'gone') {
            counts.skipped++;
            notes.push({
              code: 'deleted_here',
              severity: 'info',
              kind,
              teamExternalId: mapped.teamExternalId,
              identifier,
              url: mapped.url,
              data: {},
            });
            continue;
          }
          if (decision.op === 'create') counts.create++;
          else if (decision.conflicts.length > 0) counts.conflict++;
          else if (decision.op === 'update') counts.update++;
          else counts.same++;
          for (const c of decision.conflicts) {
            notes.push({
              code: 'conflict',
              severity: 'warning',
              kind,
              teamExternalId: mapped.teamExternalId,
              identifier,
              url: mapped.url,
              data: { field: c.field, source: short(c.source), here: short(c.here) },
            });
          }
          for (const n of mapped.notes)
            notes.push({ ...n, identifier: n.identifier ?? identifier });
          position.files += mapped.files.length;
        }
        const last = rows[rows.length - 1];
        await orm.transaction(async (tx) => {
          position.afterSeq = last?.seq ?? position.afterSeq;
          position.done += rows.length;
          await writeNotes(notes, tx);
          await keep(tx);
        });
      }
      position.afterSeq = 0;
    }

    // ---- the summary
    const people = [...map.people.entries()];
    const summary = {
      counts: position.counts,
      teams: [...map.teams.values()].map((t) => ({
        externalId: t.externalId,
        key: t.key,
        name: t.name,
        private: t.private,
        effectivePrivate: t.effectivePrivate,
        blocked: t.blocked,
        members: t.members.length,
        pending: t.pending.length,
      })),
      people: people.slice(0, SUMMARY_PEOPLE).map(([externalId, p]) => ({
        externalId,
        name: p.name,
        how: p.how,
        active: p.active,
        mayJoinPrivate: p.mayJoinPrivate,
      })),
      peopleTotal: people.length,
      exposure,
      files: { count: position.files },
      blockers: position.blockers,
    };

    // An import stops here when something blocks it, or when somebody now sees a team here who was not in the dry
    // run it follows: nothing has been written yet.
    let changed = 0;
    if (pc.run.kind === 'import') {
      // No dry run, or one with no summary, confirmed nobody: every extra person blocks.
      const [dry] = pc.run.dryRunId
        ? await orm
            .select({ summary: importRun.summary })
            .from(importRun)
            .where(eq(importRun.id, pc.run.dryRunId))
        : [];
      const confirmed = new Set<string>();
      for (const e of (dry?.summary as { exposure?: Exposure[] } | null)?.exposure ?? []) {
        for (const x of e.extra) confirmed.add(`${e.teamExternalId}|${x.memberId}`);
      }
      const fresh = exposure.flatMap((e) =>
        e.extra
          .filter((x) => !confirmed.has(`${e.teamExternalId}|${x.memberId}`))
          .map(() => e.teamExternalId),
      );
      changed = fresh.length;
      if (changed > 0) {
        await orm.transaction(async (tx) => {
          await writeNotes(
            [...new Set(fresh)].map((team) => ({
              code: 'exposure' as const,
              severity: 'blocker' as const,
              kind: 'team' as const,
              teamExternalId: team,
              identifier: map.teams.get(team)?.key ?? null,
              url: null,
              data: { count: fresh.filter((t) => t === team).length, changedSinceDryRun: true },
            })),
            tx,
          );
          await keep(tx);
        });
        summary.blockers = position.blockers;
      }
    }
    await orm.update(importRun).set({ summary }).where(eq(importRun.id, runId));
    position.stage = ORDER.length;
    await keep();
    if (pc.run.kind === 'import' && position.blockers > 0) throw new PlanStop();
  };
}

async function countStaged(orm: PhaseContext['orm'], runId: string): Promise<number> {
  const [row] = await orm
    .select({ n: sql<number>`count(*)::int` })
    .from(importItem)
    .where(eq(importItem.runId, runId));
  return row?.n ?? 0;
}

export const planPhase: Phase = createPlanPhase();
