// The reading step of a run: everything the chosen teams hold is read from Linear into the private staging table, page
// by page, and nothing else is touched. The dry run and the import then work on that copy only.
//
// It can be stopped at any moment. A page and the place to go on from are saved in one transaction, so a run that is
// killed, paused or restarted reads on from the last saved page and never starts again. A page that was read twice
// (the source changed while it was being read) is stored once, with the later version.
import { importItem } from '@torch/shared/db/schema';
import type { ImportNote, StagedKind } from '@torch/shared/import-access';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import { gatherStatistics } from '../statistics.ts';
import { createLinearClient, LinearError } from './client.ts';
import { type QueryName, type ReadingStep, readingOrder, type StagedItem } from './queries.ts';

/** More issues than this in the chosen teams is a blocker: the run stops. */
export const MAX_ISSUES = 100_000;
/** How many times one query may start again because the cursor it was going on from is not known any more. */
const MAX_RESTARTS = 3;
const ROWS_PER_INSERT = 100;

/** The reading step ended on purpose, with a line in the report; the code is the one of that line. */
export class FetchStop extends Error {
  readonly code: 'too_many_issues';
  constructor(code: 'too_many_issues') {
    super(code);
    this.code = code;
  }
}
Object.defineProperty(FetchStop.prototype, 'name', { value: 'FetchStop' });

type Position = { query: number; cursor: string | null; stopped?: 'too_many_issues' };

function readPosition(raw: Record<string, unknown>): Position {
  const query = typeof raw.query === 'number' && raw.query >= 0 ? Math.floor(raw.query) : 0;
  const cursor = typeof raw.cursor === 'string' ? raw.cursor : null;
  return {
    query,
    cursor,
    ...(raw.stopped === 'too_many_issues' ? { stopped: 'too_many_issues' as const } : {}),
  };
}

/** What a staged object needs to exist in the staging table too, or it is not kept. `null` means: nothing. */
type Needs = { kind: StagedKind; id: string }[];

export function createFetchPhase(options: { maxIssues?: number } = {}): Phase {
  const maxIssues = options.maxIssues ?? MAX_ISSUES;

  return async function fetchPhase(ctx: PhaseContext): Promise<void> {
    let position = readPosition(ctx.run.position);
    if (position.stopped) throw new FetchStop(position.stopped);
    const order = readingOrder(ctx.options.teamIds);
    const subscribersStage = order.length;
    const checksStage = order.length + 1;
    const doneStage = order.length + 2;
    if (position.query >= doneStage) return;
    const chosen = new Set(ctx.options.teamIds);

    const client = createLinearClient({
      http: ctx.http,
      key: await ctx.key(),
      signal: ctx.signal,
      onWait: (until) =>
        ctx.save({ ...position }, { waitingUntil: until ? until.toISOString() : null }),
    });

    const runId = ctx.run.id;
    const workspaceId = ctx.run.workspaceId;

    const stagedCount = async (db: Pick<Tx, 'select'>, kind?: StagedKind): Promise<number> => {
      const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(importItem)
        .where(
          kind
            ? and(eq(importItem.runId, runId), eq(importItem.kind, kind))
            : eq(importItem.runId, runId),
        );
      return row?.n ?? 0;
    };

    /** The staged objects among the ones wanted, as `kind/id` strings. */
    async function present(needs: Needs): Promise<Set<string>> {
      const found = new Set<string>();
      const byKind = new Map<StagedKind, Set<string>>();
      for (const need of needs)
        byKind.set(need.kind, (byKind.get(need.kind) ?? new Set()).add(need.id));
      for (const [kind, ids] of byKind) {
        const rows = await ctx.orm
          .select({ id: importItem.externalId })
          .from(importItem)
          .where(
            and(
              eq(importItem.runId, runId),
              eq(importItem.kind, kind),
              inArray(importItem.externalId, [...ids]),
            ),
          );
        for (const row of rows) found.add(`${kind}/${row.id}`);
      }
      return found;
    }

    async function keep(step: ReadingStep, items: StagedItem[]): Promise<StagedItem[]> {
      const wanted = items.map((item) => requirements(step.query, item, chosen));
      const needs = wanted.flatMap((w) => w ?? []);
      const have = needs.length > 0 ? await present(needs) : new Set<string>();
      return items.filter((_, index) => {
        const w = wanted[index];
        return w?.every((n) => have.has(`${n.kind}/${n.id}`)) ?? false;
      });
    }

    // The rows of the run's staged copy, as the last page saved counted them, and where the kind being read began. A
    // pass that starts in the middle of a run does not know the second: it takes the whole copy as brought, once.
    let staged = 0;
    let before = 0;

    async function store(
      items: StagedItem[],
      next: Position,
      extra?: (tx: Tx) => Promise<void>,
    ): Promise<void> {
      // One statement cannot change a row twice: when an object is on the page twice, the last one is kept.
      const unique = new Map<string, StagedItem>();
      for (const item of items) unique.set(`${item.kind}/${item.externalId}`, item);
      const rows = [...unique.values()].map((item) => ({
        workspaceId,
        runId,
        kind: item.kind,
        externalId: item.externalId,
        teamExternalId: item.teamExternalId,
        parentExternalId: item.parentExternalId,
        payload: item.payload as Record<string, unknown>,
      }));
      await ctx.orm.transaction(async (tx) => {
        for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
          await tx
            .insert(importItem)
            .values(rows.slice(i, i + ROWS_PER_INSERT))
            .onConflictDoUpdate({
              target: [importItem.runId, importItem.kind, importItem.externalId],
              set: {
                teamExternalId: sql`excluded.team_external_id`,
                parentExternalId: sql`excluded.parent_external_id`,
                payload: sql`excluded.payload`,
              },
            });
        }
        await extra?.(tx);
        staged = await stagedCount(tx);
        await ctx.save({ ...next }, { done: staged, total: null }, tx);
      });
      position = next;
    }

    // ---- the queries, in order, one after the other
    const from = position.query;
    for (let index = from; index < order.length; index++) {
      const step = order[index] as ReadingStep;
      if (index > from && order[index - 1]?.query !== step.query) before = staged;
      let cursor = index === position.query ? position.cursor : null;
      let restarts = 0;
      for (;;) {
        let page: Awaited<ReturnType<typeof client.run>>;
        try {
          page = await client.run(
            step.query,
            { after: cursor },
            { teamId: step.teamId, teamIds: ctx.options.teamIds },
          );
        } catch (error) {
          // A cursor the source no longer knows: that query starts again, and only that one.
          if (
            error instanceof LinearError &&
            error.code === 'invalid_answer' &&
            cursor !== null &&
            restarts < MAX_RESTARTS
          ) {
            restarts++;
            cursor = null;
            await ctx.save({ query: index, cursor: null }, {});
            position = { query: index, cursor: null };
            continue;
          }
          throw error;
        }
        // No cursor, or the one just used again: a service that would keep us reading for ever.
        if (page.hasNextPage && (!page.endCursor || page.endCursor === cursor))
          throw new LinearError('invalid_answer');
        const next: Position = page.hasNextPage
          ? { query: index, cursor: page.endCursor }
          : { query: index + 1, cursor: null };
        const kept = await keep(step, page.items);
        await store(kept, next);
        if (step.query === 'issues' && (await stagedCount(ctx.orm, 'issue')) > maxIssues) {
          const note: ImportNote = {
            code: 'too_many_issues',
            severity: 'blocker',
            kind: 'issue',
            teamExternalId: null,
            identifier: null,
            url: null,
            data: { limit: maxIssues },
          };
          await ctx.orm.transaction(async (tx) => {
            await ctx.note([note], tx);
            await ctx.save({ ...next, stopped: 'too_many_issues' }, {}, tx);
          });
          throw new FetchStop('too_many_issues');
        }
        if (!page.hasNextPage) break;
        cursor = page.endCursor;
      }
      // A kind has all arrived: what is read next looks it up by id.
      if (order[index + 1]?.query !== step.query)
        await gatherStatistics(ctx.orm, 'staged', staged - before);
    }

    // ---- the issues that have more subscribers than the first page of them: the rest is asked for, issue by issue
    if (position.query <= subscribersStage) {
      for (;;) {
        const [pending] = await ctx.orm
          .select({ id: importItem.externalId, payload: importItem.payload })
          .from(importItem)
          .where(
            and(
              eq(importItem.runId, runId),
              eq(importItem.kind, 'issue'),
              sql`${importItem.payload} -> 'subscribers' -> 'pageInfo' ->> 'hasNextPage' = 'true'`,
            ),
          )
          .orderBy(asc(importItem.seq))
          .limit(1);
        if (!pending) break;
        const nodes: { id: string }[] = [];
        let after: string | null = null;
        for (;;) {
          const page: Awaited<ReturnType<typeof client.run>> = await client.run(
            'issueSubscribers',
            { after },
            { issueId: pending.id },
          );
          for (const item of page.items) nodes.push({ id: item.externalId });
          if (!page.hasNextPage) break;
          if (!page.endCursor || page.endCursor === after) throw new LinearError('invalid_answer');
          after = page.endCursor;
        }
        const payload = {
          ...pending.payload,
          subscribers: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
        };
        await store(
          [
            {
              kind: 'issue',
              externalId: pending.id,
              teamExternalId: teamOf(pending.payload),
              parentExternalId: parentOf(pending.payload),
              payload,
            },
          ],
          { query: subscribersStage, cursor: null },
        );
      }
    }

    // ---- what Linear says each team holds, against what was read
    if (position.query <= checksStage) {
      const teams = await ctx.orm
        .select({ id: importItem.externalId, payload: importItem.payload })
        .from(importItem)
        .where(and(eq(importItem.runId, runId), eq(importItem.kind, 'team')))
        .orderBy(asc(importItem.seq));
      const notes: ImportNote[] = [];
      for (const team of teams) {
        const expected = (team.payload as { issueCount?: unknown }).issueCount;
        if (typeof expected !== 'number') continue;
        const [row] = await ctx.orm
          .select({ n: sql<number>`count(*)::int` })
          .from(importItem)
          .where(
            and(
              eq(importItem.runId, runId),
              eq(importItem.kind, 'issue'),
              eq(importItem.teamExternalId, team.id),
              sql`${importItem.payload} ->> 'trashed' is distinct from 'true'`,
            ),
          );
        const staged = row?.n ?? 0;
        if (staged < expected) {
          const key = (team.payload as { key?: unknown }).key;
          notes.push({
            code: 'count_mismatch',
            severity: 'warning',
            kind: 'issue',
            teamExternalId: team.id,
            identifier: typeof key === 'string' ? key : null,
            url: null,
            data: { staged, expected },
          });
        }
      }
      await store([], { query: doneStage, cursor: null }, (tx) => ctx.note(notes, tx));
    }
  };
}

export const fetchPhase: Phase = createFetchPhase();

// ---------------------------------------------------------------- what is kept

const teamOf = (payload: unknown): string | null =>
  (payload as { team?: { id?: string } | null }).team?.id ?? null;
const parentOf = (payload: unknown): string | null =>
  (payload as { parent?: { id?: string } | null }).parent?.id ?? null;

/**
 * What a staged object needs before it is kept. `null`: it does not belong to the chosen teams. An empty list: it
 * stands on its own. Otherwise: the objects it refers to must be staged already (a relation of an issue that was not
 * read, a comment of a project that is not ours, ...). The reading order puts parents before what refers to them.
 */
function requirements(
  query: QueryName,
  item: StagedItem,
  chosen: ReadonlySet<string>,
): Needs | null {
  const payload = item.payload as Record<
    string,
    { id?: string; nodes?: { id: string }[] } | null | undefined
  >;
  const own = item.teamExternalId;
  const ofChosenTeam = own === null || chosen.has(own);
  const parent = item.parentExternalId;
  const needs = (kind: StagedKind, id: string | null | undefined): Needs =>
    id ? [{ kind, id }] : [];
  switch (query) {
    case 'users':
    case 'initiatives':
      return [];
    case 'teams':
      return chosen.has(item.externalId) ? [] : null;
    case 'teamMemberships':
    case 'workflowStates':
    case 'issueLabels':
    case 'cycles':
    case 'issues':
    case 'customViews':
    case 'templates':
      return ofChosenTeam ? [] : null;
    case 'projects': {
      const teams = payload.teams?.nodes ?? [];
      return teams.some((t) => chosen.has(t.id)) ? [] : null;
    }
    case 'projectMilestones':
    case 'projectUpdates':
      return needs('project', parent);
    case 'initiativeUpdates':
      return needs('initiative', parent);
    case 'initiativeToProjects':
      return [...needs('initiative', parent), ...needs('project', payload.project?.id)];
    case 'documents': {
      if (!ofChosenTeam) return null;
      return [
        ...needs('project', payload.project?.id),
        ...needs('initiative', payload.initiative?.id),
        ...needs('issue', payload.issue?.id),
      ];
    }
    case 'issueRelations':
    case 'attachments':
      return needs('issue', parent);
    case 'issueComments':
    case 'descriptionComments':
      return needs('issue', parent);
    case 'projectComments':
      return needs('project', parent);
    case 'projectUpdateComments':
      return needs('project_update', parent);
    case 'documentComments':
      return needs('document', parent);
    case 'initiativeComments':
      return needs('initiative', parent);
    case 'initiativeUpdateComments':
      return needs('initiative_update', parent);
    case 'viewer':
    case 'inspect':
    case 'issueSubscribers':
      return null;
  }
}
