// What one reader may see of a run's report. A run reads a whole workspace of the other tool, private teams included, and
// the people who run it are owners and administrators, who do not see every private team here. So every line of the
// report, and every part of its summary, is judged against this reader before it leaves the server:
//  - a team that exists here is seen by the people who see it here (members of a private team, everybody for a public one);
//  - a team that does not exist here yet is seen when it is public in the other tool, or by the person who typed the key
//    (their key shows it to them there anyway);
//  - a line about a file is seen by the people who see the object that holds the file, and carries no address;
//  - a line about nothing in particular (a person, the workspace) is seen by every owner and administrator.
// What is not seen is counted and nothing else: no name, key, title, identifier, address or person.

import type { ImportRunRow } from '@torch/shared/db/schema';
import { externalRef, importConnection, importNote, team } from '@torch/shared/db/schema';
import type { ImportNoteCount, ImportReport, ImportReportTeam } from '@torch/shared/import-access';
import { type Actor, canSeeTeam } from '@torch/shared/permissions';
import { and, asc, eq, gt, inArray, isNotNull, not, notInArray, type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { visibleOwnerIds } from '../files/embedded.ts';
import { importedId } from '../ids.ts';

export type Reader = {
  /** False for a team this reader may not see, and for one nothing is known about. `null` (no team) is seen. */
  seesTeam(externalId: string | null): boolean;
  /** The external ids of the teams this reader sees. */
  visibleTeams(): readonly string[];
  /** Looks up, in one query per type, which of these objects (that hold files) this reader sees. Remembers the answers. */
  loadOwners(owners: readonly { type: string; id: string }[]): Promise<void>;
  /** Does this reader see the object that holds a file? Only what `loadOwners` was given; anything else is not seen. */
  seesFileOwner(ownerType: string, ownerId: string): boolean;
};

type SummaryTeam = { externalId: string; private: boolean };

const asTeams = (summary: Record<string, unknown> | null): Record<string, unknown>[] =>
  Array.isArray(summary?.teams) ? (summary.teams as Record<string, unknown>[]) : [];

export async function readerOf(tx: Tx, actor: Actor, run: ImportRunRow): Promise<Reader> {
  const workspaceId = run.workspaceId;
  const options = run.options as { teamIds?: unknown };
  const summaryTeams: SummaryTeam[] = asTeams(run.summary)
    .filter((t) => typeof t.externalId === 'string')
    .map((t) => ({ externalId: t.externalId as string, private: t.private !== false }));
  const external = new Set<string>([
    ...(Array.isArray(options.teamIds)
      ? (options.teamIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : []),
    ...summaryTeams.map((t) => t.externalId),
  ]);
  const idOf = new Map([...external].map((e) => [e, importedId(workspaceId, 'team', e)]));
  const rows =
    external.size === 0
      ? []
      : await tx
          .select({ id: team.id, private: team.private })
          .from(team)
          .where(and(eq(team.workspaceId, workspaceId), inArray(team.id, [...idOf.values()])));
  // A team the import wrote and has not published (or holds back) is not here yet for whoever reads the report: nobody sees
  // it in the product, so the lines about it are seen as for a team that does not exist, by the person who typed the key
  // and when it is public in the other tool.
  const unpublished =
    rows.length === 0
      ? new Set<string>()
      : new Set(
          (
            await tx
              .select({ id: externalRef.subjectId })
              .from(externalRef)
              .where(
                and(
                  eq(externalRef.workspaceId, workspaceId),
                  eq(externalRef.subjectType, 'team'),
                  inArray(
                    externalRef.subjectId,
                    rows.map((r) => r.id),
                  ),
                  sql`${externalRef.base} ->> 'unpublished' = '1'`,
                ),
              )
          ).map((r) => r.id),
        );
  const here = new Map(rows.filter((r) => !unpublished.has(r.id)).map((r) => [r.id, r]));
  const [connection] = await tx
    .select({ createdBy: importConnection.createdBy })
    .from(importConnection)
    .where(
      and(eq(importConnection.workspaceId, workspaceId), eq(importConnection.id, run.connectionId)),
    );
  const connected = connection?.createdBy === actor.memberId;
  const publicThere = new Map(summaryTeams.map((t) => [t.externalId, !t.private]));

  const visible = new Map<string, boolean>();
  for (const [ext, id] of idOf) {
    const row = here.get(id);
    visible.set(
      ext,
      row
        ? canSeeTeam(actor, { id: row.id, workspaceId, private: row.private })
        : connected || publicThere.get(ext) === true,
    );
  }

  const owners = new Map<string, boolean>();
  return {
    seesTeam: (externalId) => externalId === null || visible.get(externalId) === true,
    visibleTeams: () => [...visible].filter(([, v]) => v).map(([k]) => k),
    async loadOwners(wanted) {
      const byType = new Map<string, Set<string>>();
      for (const { type, id } of wanted) {
        if (owners.has(`${type}/${id}`)) continue;
        const set = byType.get(type) ?? new Set<string>();
        set.add(id);
        byType.set(type, set);
      }
      for (const [type, ids] of byType) {
        const seen = await visibleOwnerIds(tx, actor, type, [...ids]);
        for (const id of ids) owners.set(`${type}/${id}`, seen.has(id));
      }
    },
    seesFileOwner: (type, id) => owners.get(`${type}/${id}`) === true,
  };
}

/** Where the lines of a run's report are, as one reader may see them. */
export type NoteScope = {
  /** All the lines of the run, narrowed by a code if there is one. */
  all(code?: string): SQL;
  /** Lines about a team this reader does not see, or about one nothing is known about. */
  teamHidden: SQL;
  /** Lines that are not about such a team. */
  teamShown: SQL;
};

export function scopeOf(run: ImportRunRow, reader: Reader): NoteScope {
  const visible = reader.visibleTeams();
  const teamHidden = and(
    isNotNull(importNote.teamExternalId),
    visible.length > 0 ? notInArray(importNote.teamExternalId, [...visible]) : sql`true`,
  ) as SQL;
  return {
    all: (code) =>
      and(
        eq(importNote.workspaceId, run.workspaceId),
        eq(importNote.runId, run.id),
        code ? eq(importNote.code, code) : undefined,
      ) as SQL,
    teamHidden,
    teamShown: not(teamHidden),
  };
}

/** The owner a line about a file names (by our ids), if it names one. */
export const ownerOf = (data: Record<string, unknown>): { type: string; id: string } | null =>
  typeof data.ownerType === 'string' && typeof data.ownerId === 'string'
    ? { type: data.ownerType, id: data.ownerId }
    : null;

const CHUNK = 1000;

/**
 * How many lines of the selection this reader does not see, per code: the ones about a team they do not see, and the ones
 * about a file of an object they do not see. The files are looked up a chunk at a time, one query per type of owner.
 */
export async function hiddenByCode(
  tx: Tx,
  reader: Reader,
  scope: NoteScope,
  code?: string,
): Promise<Map<string, number>> {
  const hidden = new Map<string, number>();
  const add = (c: string, n: number) => hidden.set(c, (hidden.get(c) ?? 0) + n);
  const byTeam = await tx
    .select({ code: importNote.code, n: sql<number>`count(*)::int` })
    .from(importNote)
    .where(and(scope.all(code), scope.teamHidden))
    .groupBy(importNote.code);
  for (const row of byTeam) add(row.code, row.n);
  let after: string | undefined;
  for (;;) {
    const rows = await tx
      .select({ id: importNote.id, code: importNote.code, data: importNote.data })
      .from(importNote)
      .where(
        and(
          scope.all(code),
          scope.teamShown,
          sql`${importNote.data} ->> 'ownerId' is not null and ${importNote.data} ->> 'ownerType' is not null`,
          after ? gt(importNote.id, after) : undefined,
        ),
      )
      .orderBy(asc(importNote.id))
      .limit(CHUNK);
    const owners = rows.flatMap((r) => ownerOf(r.data) ?? []);
    await reader.loadOwners(owners);
    for (const r of rows) {
      const owner = ownerOf(r.data);
      if (owner && !reader.seesFileOwner(owner.type, owner.id)) add(r.code, 1);
    }
    if (rows.length < CHUNK) break;
    after = rows[rows.length - 1]?.id;
  }
  return hidden;
}

/** For each code of the report: lines this reader sees, and lines they do not. */
export async function noteCountsFor(
  tx: Tx,
  reader: Reader,
  run: ImportRunRow,
): Promise<ImportNoteCount[]> {
  const scope = scopeOf(run, reader);
  const totals = await tx
    .select({ code: importNote.code, n: sql<number>`count(*)::int` })
    .from(importNote)
    .where(scope.all())
    .groupBy(importNote.code)
    .orderBy(asc(importNote.code));
  const hidden = await hiddenByCode(tx, reader, scope);
  return totals.map((t) => {
    const h = hidden.get(t.code) ?? 0;
    return { code: t.code as ImportNoteCount['code'], visible: t.n - h, hidden: h };
  });
}

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The summary of a plan as this reader may see it; null while the plan has not written one. */
export function reportFor(
  summary: Record<string, unknown> | null,
  reader: Reader,
  noteCounts: ImportNoteCount[],
): ImportReport | null {
  if (!summary || !Array.isArray(summary.teams)) return null;
  const teams: ImportReportTeam[] = [];
  let hiddenTeams = 0;
  for (const raw of summary.teams as unknown[]) {
    const t = obj(raw);
    const externalId = str(t.externalId);
    if (!reader.seesTeam(externalId) || externalId === '') {
      hiddenTeams++;
      continue;
    }
    teams.push({
      externalId,
      key: str(t.key),
      name: str(t.name),
      private: t.private === true,
      effectivePrivate: t.effectivePrivate === true,
      blocked: t.blocked === true,
      members: count(t.members),
      pending: count(t.pending),
    });
  }
  const people = (Array.isArray(summary.people) ? (summary.people as unknown[]) : []).map((raw) => {
    const p = obj(raw);
    return {
      externalId: str(p.externalId),
      name: str(p.name),
      how: str(p.how, 'new') as ImportReport['people'][number]['how'],
      active: p.active === true,
      mayJoinPrivate: p.mayJoinPrivate === true,
    };
  });
  const exposure = (Array.isArray(summary.exposure) ? (summary.exposure as unknown[]) : [])
    .map((raw) => obj(raw))
    .filter((e) => reader.seesTeam(str(e.teamExternalId)) && str(e.teamExternalId) !== '')
    .map((e) => ({
      teamExternalId: str(e.teamExternalId),
      sees: (Array.isArray(e.sees) ? e.sees : []).filter((x): x is string => typeof x === 'string'),
      extra: (Array.isArray(e.extra) ? e.extra : []).map((x) => {
        const extra = obj(x);
        return {
          memberId: str(extra.memberId),
          name: str(extra.name),
          why: (extra.why === 'cannot_see_it_there'
            ? 'cannot_see_it_there'
            : 'no_linear_account') as 'no_linear_account' | 'cannot_see_it_there',
        };
      }),
      pending: (Array.isArray(e.pending) ? e.pending : []).filter(
        (x): x is string => typeof x === 'string',
      ),
    }));
  return {
    counts: obj(summary.counts) as ImportReport['counts'],
    teams,
    hiddenTeams,
    people,
    peopleTotal: count(summary.peopleTotal),
    exposure,
    files: { count: count(obj(summary.files).count) },
    blockers: count(summary.blockers),
    noteCounts,
  };
}
