// The write step of a run: people, then teams and what hangs on them, then issues, relations and comments, then what a
// second run adds (what is gone from the source, the numbers of the teams). Everything is written in batches, each in one
// transaction that also keeps the place the run has reached, so a run that is stopped at any moment, by a kill or by an
// error, goes on from the last batch that was kept and ends in the same database as a run that was never stopped.
//
// Nothing written here is visible, mailed or notified: new teams stay private with no members until `publishPhase`, and
// nothing here writes to `event`. A person who joined or left since the plan is met the way `people.ts` says.
import { importItem } from '@torch/shared/db/schema';
import type { ImportCounts, ImportKind } from '@torch/shared/import-access';
import { and, asc, eq, gt, inArray, type SQL, sql } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { loadMapContext } from '../context-load.ts';
import { noteOf, type SourceItem } from '../map/types.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import { gatherStatistics } from '../statistics.ts';
import { writeAttachedBatch } from './comments.ts';
import { writeContainerBatch } from './containers.ts';
import { type Env, emptyCounts, isRetryable, type PerTeam } from './engine.ts';
import { BLOCK_ISSUES, writeCounters, writeIssueBatch, writeParentBatch } from './issues.ts';
import { BRAKE, driveMissing } from './moves.ts';
import { writePeople } from './people.ts';
import { WriteStop } from './stop.ts';

export type StageId =
  | 'people'
  | 'team'
  | 'state'
  | 'label-groups'
  | 'label'
  | 'cycle'
  | 'project'
  | 'milestone'
  | 'project_update'
  | 'document'
  | 'template'
  | 'issue'
  | 'issue-parents'
  | 'relation'
  | 'comment-roots'
  | 'comment-replies'
  | 'link'
  | 'missing'
  | 'counters';

export type WriteState = {
  /** Index in `STAGES` of the stage being written; `STAGES.length` when done. */
  stage: number;
  afterSeq: number;
  counts: ImportCounts;
  perTeam: PerTeam;
  done: number;
};

export type WriteOptions = {
  /** Objects per batch; the default is 200 (500 for comments). */
  blockSize?: number;
  /** Test code only: lowers the brake of what the source no longer returns. */
  brake?: { minimum: number; fraction: number };
  /** Test code only: write these stages and no others. */
  only?: readonly StageId[];
  /** Test code only: called when the lookups are built, before the first write. */
  afterContext?: () => Promise<void>;
  /** Test code only: called after each batch has committed, with the number of batches done so far. */
  afterBatch?: (done: { stage: StageId; batches: number }) => Promise<void> | void;
};

type Stage = {
  id: StageId;
  kind?: ImportKind;
  where?: SQL;
  block: number;
  /** Writes one batch of staged objects, or (a stage with no objects) the whole stage. */
  run(tx: Tx, env: Env, items: SourceItem[]): Promise<void>;
  /** A stage that drives its own transactions; it keeps its place in `state.afterSeq`. */
  drive?(drive: Drive): Promise<void>;
};

/** What a stage that drives its own transactions is given. */
export type Drive = {
  pc: PhaseContext;
  orm: PhaseContext['orm'];
  /** The state as the last committed batch left it. */
  state: WriteState;
  /** An environment for reads between batches. */
  env(): Env;
  /** One transaction with the place it reaches; `work` edits the draft. */
  batch(work: (tx: Tx, env: Env, draft: WriteState) => Promise<void>): Promise<void>;
};

const container = (id: StageId, kind: ImportKind, where?: SQL): Stage => ({
  id,
  kind,
  where,
  block: 200,
  run: (tx, env, items) => writeContainerBatch(tx, env, kind, items),
});

const NO_PARENT = sql`coalesce(jsonb_typeof(${importItem.payload} -> 'parent'), 'null') <> 'object'`;
const HAS_PARENT = sql`jsonb_typeof(${importItem.payload} -> 'parent') = 'object'`;

const attached = (id: StageId, kind: 'relation' | 'comment' | 'link', where?: SQL): Stage => ({
  id,
  kind,
  where,
  block: kind === 'comment' ? 500 : 500,
  run: (tx, env, items) => writeAttachedBatch(tx, env, kind, items),
});

const IS_GROUP = sql`${importItem.payload} ->> 'isGroup' = 'true'`;

export const STAGES: readonly Stage[] = [
  {
    id: 'people',
    block: 0,
    run: async (tx, env) => {
      await writePeople(tx, env);
    },
  },
  container('team', 'team'),
  container('state', 'state'),
  container('label-groups', 'label', IS_GROUP),
  container('label', 'label', sql`coalesce(${importItem.payload} ->> 'isGroup', '') <> 'true'`),
  container('cycle', 'cycle'),
  container('project', 'project'),
  container('milestone', 'milestone'),
  container('project_update', 'project_update'),
  container('document', 'document'),
  container('template', 'template'),
  {
    id: 'issue',
    kind: 'issue',
    block: BLOCK_ISSUES,
    run: (tx, env, items) => writeIssueBatch(tx, env, items),
  },
  {
    id: 'issue-parents',
    kind: 'issue',
    block: 500,
    run: (tx, env, items) => writeParentBatch(tx, env, items),
  },
  attached('relation', 'relation'),
  attached('comment-roots', 'comment', NO_PARENT),
  attached('comment-replies', 'comment', HAS_PARENT),
  attached('link', 'link'),
  {
    id: 'missing',
    block: 0,
    run: async () => {},
    drive: (drive) => driveMissing(drive),
  },
  {
    id: 'counters',
    block: 0,
    run: (tx, env) => writeCounters(tx, env),
  },
];

/** The rows the run staged, by kind. */
async function countStaged(pc: PhaseContext): Promise<Map<string, number>> {
  const rows = await pc.orm
    .select({ kind: importItem.kind, n: sql<number>`count(*)::int` })
    .from(importItem)
    .where(eq(importItem.runId, pc.run.id))
    .groupBy(importItem.kind);
  return new Map(rows.map((row) => [row.kind, row.n]));
}

export function createWritePhase(options: WriteOptions = {}): Phase {
  return async function writePhase(pc: PhaseContext): Promise<void> {
    const { orm } = pc;
    const saved = (pc.run.position as { write?: WriteState }).write;
    const state: WriteState = saved ?? {
      stage: 0,
      afterSeq: 0,
      counts: emptyCounts(),
      perTeam: {},
      done: 0,
    };
    const staged = await countStaged(pc);
    const total = [...staged.values()].reduce((sum, n) => sum + n, 0);
    const { map, known } = await loadMapContext(pc, 500);
    await options.afterContext?.();
    const now = pc.now();
    let batches = 0;

    const keep = (draft: WriteState, tx?: Tx) =>
      pc.save({ ...pc.run.position, write: draft }, { done: draft.done, total }, tx);

    /**
     * One batch in its own transaction, with the place it reaches. A deadlock victim is run again from the start; what
     * `work` changed in the draft and the counts becomes the state only when the transaction has committed.
     */
    const inBatch = async (
      stageId: StageId,
      work: (tx: Tx, env: Env, draft: WriteState) => Promise<void>,
    ): Promise<void> => {
      for (let attempt = 1; ; attempt++) {
        const draft: WriteState = structuredClone(state);
        const env = envFor(draft);
        try {
          await orm.transaction(async (tx) => {
            await work(tx, env, draft);
            await keep(draft, tx);
          });
          Object.assign(state, draft);
          for (const after of env.afterCommit) await after();
          batches++;
          await options.afterBatch?.({ stage: stageId, batches });
          return;
        } catch (error) {
          if (attempt < 4 && isRetryable(error)) continue;
          await explainNumberClash(error);
          throw error;
        }
      }
    };

    /**
     * A number of a team that another issue holds (the source never gives a number to another issue, but a copy made here
     * could) is not a fault to try again: the run ends with `team_changed`, and one line names the team.
     */
    const explainNumberClash = async (error: unknown): Promise<void> => {
      const cause = (error as { cause?: { code?: string; constraint?: string; detail?: string } })
        .cause;
      if (cause?.code !== '23505' || cause.constraint !== 'issue_team_number_unique') return;
      const id = /Key \(team_id, number\)=\(([0-9a-f-]{36}),/.exec(cause.detail ?? '')?.[1];
      const t = [...map.teams.values()].find((x) => x.id === id);
      await pc.note([
        noteOf('team_changed', 'blocker', 'issue', {
          teamExternalId: t?.externalId ?? null,
          identifier: t?.key ?? null,
          data: { reason: 'number_taken' },
        }),
      ]);
      throw new WriteStop('team_changed');
    };

    const envFor = (draft: WriteState): Env => ({
      pc,
      map,
      workspaceId: pc.run.workspaceId,
      policy: { conflicts: pc.options.conflicts },
      now,
      counts: draft.counts,
      afterCommit: [],
      notes: [],
      brake: options.brake ?? BRAKE,
      perTeam: draft.perTeam,
    });

    const batch = (
      stage: Stage,
      items: SourceItem[],
      last: number | null,
      advance = false,
    ): Promise<void> =>
      inBatch(stage.id, async (tx, env, draft) => {
        await stage.run(tx, env, items);
        draft.done += items.length;
        if (last !== null) draft.afterSeq = last;
        // A stage with no objects of its own is done with its one batch: the place moves in the same transaction.
        if (advance) {
          draft.stage = state.stage + 1;
          draft.afterSeq = 0;
        }
      });

    while (state.stage < STAGES.length) {
      const stage = STAGES[state.stage] as Stage;
      if (options.only && !options.only.includes(stage.id)) {
        state.stage++;
        state.afterSeq = 0;
        continue;
      }
      if (stage.drive) {
        // A stage that is many transactions of its own (the scan of a large team is far over the bound of one).
        await stage.drive({
          pc,
          orm,
          state,
          env: () => envFor(state),
          batch: (work) => inBatch(stage.id, work),
        });
        if (pc.signal.aborted) return;
        await inBatch(stage.id, async (_tx, _env, draft) => {
          draft.stage = state.stage + 1;
          draft.afterSeq = 0;
        });
        continue;
      }
      if (!stage.kind) {
        if (pc.signal.aborted) return;
        await batch(stage, [], null, true);
        continue;
      }
      const block = options.blockSize ?? stage.block;
      // Whether this stage fills the large tables; their first block is enough for the planner to stop guessing.
      const fills = stage.kind === 'issue' || stage.kind === 'comment';
      const rowsOfKind = staged.get(stage.kind) ?? 0;
      let first = fills;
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
              eq(importItem.runId, pc.run.id),
              eq(importItem.kind, stage.kind),
              gt(importItem.seq, state.afterSeq),
              stage.where,
            ),
          )
          .orderBy(asc(importItem.seq))
          .limit(block);
        if (rows.length === 0) break;
        known.clear();
        if (stage.kind === 'comment') {
          // A reply needs its parent to be staged: the parents of this block are looked up.
          const parents = rows
            .map((r) => (r.payload as { parent?: { id?: string } | null }).parent?.id)
            .filter((id): id is string => !!id);
          if (parents.length > 0) {
            const found = await orm
              .select({ id: importItem.externalId })
              .from(importItem)
              .where(
                and(
                  eq(importItem.runId, pc.run.id),
                  eq(importItem.kind, 'comment'),
                  inArray(importItem.externalId, parents),
                ),
              );
            for (const f of found) known.add(f.id);
          }
        }
        await batch(
          stage,
          rows.map((r) => ({
            externalId: r.externalId,
            teamExternalId: r.team,
            parentExternalId: r.parent,
            payload: r.payload,
          })),
          rows[rows.length - 1]?.seq ?? null,
        );
        if (first) await gatherStatistics(orm, 'written', rowsOfKind);
        first = false;
      }
      if (fills) await gatherStatistics(orm, 'written', rowsOfKind);
      state.stage++;
      state.afterSeq = 0;
    }
    state.stage = STAGES.length;
    await keep(state);
  };
}

export const writePhase: Phase = createWritePhase();
