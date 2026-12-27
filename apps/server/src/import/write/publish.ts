// Publishing: the one step that makes imported teams visible, and the only one that gives anybody a place in them. Until
// now every new team was private with no members and every row of it hung on that, so nobody could read any of it.
//
// One transaction per team, under its row lock, and everything that decides is read again inside it: the team as it is
// (somebody may have opened it, closed it or put people in it since the plan), the people of the workspace and who they
// are, the rule of the fields. What the plan said is never an input. In that transaction:
//   - the members the source lists, by the private rule when either side is private (a person who cannot sign in yet is
//     "pending" and is added by a later run once they have joined);
//   - the visibility the merge says. A team is never public for a moment on the way to private: all of this is one
//     commit, and a team that must become private was already closed by the team stage of the write;
//   - a check of who will see the team here and did not see it there: a person who was not named in the confirmed dry run
//     keeps the team unpublished, with a blocker in the report, while the other teams go on.
// Then, once, `accessChanged` for the whole workspace so every open request is authorised again, and the initiatives and
// views, which hang on teams and projects and would be seen at once.
//
// Nothing here writes an event, a notification, a mail or an invite.
import { importItem, importRun, team, teamMember } from '@torch/shared/db/schema';
import type { ImportCounts } from '@torch/shared/import-access';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { loadMapContext } from '../context-load.ts';
import { loadHere, loadHereMembers, UNPUBLISHED } from '../here.ts';
import { type Exposure, teamViewers } from '../map/exposure.ts';
import { mapItem } from '../map/index.ts';
import type { PersonPlan } from '../map/people.ts';
import { noteOf, type SourceItem, type TeamInfo } from '../map/types.ts';
import { type Base, decideObject, fingerprint } from '../merge.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import { writeContainerBatch } from './containers.ts';
import {
  bumpTeam,
  chunk,
  type Env,
  emptyCounts,
  isRetryable,
  lockTeams,
  type PerTeam,
  writeNotes,
  writeRefs,
} from './engine.ts';

export type PublishState = {
  /** `teams`, then `initiative`, then `view`, then `done`. */
  stage: 'teams' | 'initiative' | 'view' | 'done';
  /** The teams of the source (by their id there) that are finished: published, or held back with a blocker. */
  teams: string[];
  held: string[];
  /** Somebody's access changed: the bus is told once, after the last commit of the teams. */
  changed: boolean;
  notified: boolean;
  afterSeq: number;
  counts: ImportCounts;
  perTeam: PerTeam;
};

export type PublishOptions = {
  /** Test code only: called after each team committed, with the id of the team in the source. */
  afterTeam?: (teamExternalId: string) => Promise<void> | void;
  /** Test code only: called when the lookups are built, before the first team. */
  afterContext?: () => Promise<void>;
};

type Result = { held: boolean; changed: boolean };

const canonicalBase = (base: Base): [string, string | string[]][] =>
  Object.entries(base).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const sortedUnique = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

/** The team as the staged copy has it, mapped again: only its source side matters here. */
async function stagedTeam(tx: Tx, runId: string, externalId: string): Promise<SourceItem | null> {
  const [row] = await tx
    .select({
      externalId: importItem.externalId,
      team: importItem.teamExternalId,
      parent: importItem.parentExternalId,
      payload: importItem.payload,
    })
    .from(importItem)
    .where(
      and(
        eq(importItem.runId, runId),
        eq(importItem.kind, 'team'),
        eq(importItem.externalId, externalId),
      ),
    );
  return row
    ? {
        externalId: row.externalId,
        teamExternalId: row.team,
        parentExternalId: row.parent,
        payload: row.payload,
      }
    : null;
}

/** Publishes one team. Everything is read again under the lock of its row. */
async function publishTeam(
  tx: Tx,
  env: Env,
  info: TeamInfo,
  confirmed: ReadonlySet<string>,
  plansByMember: ReadonlyMap<string, PersonPlan>,
): Promise<Result> {
  const w = env.workspaceId;
  await lockTeams(tx, w, [info.id]);
  const rows = await loadHere(tx, w, 'team', [info.id]);
  const here = rows.get(info.id);
  // A team deleted here since the first run stays deleted; one that is not ours (no hold, no reference) is left alone.
  if (!here) return { held: false, changed: false };

  const staged = await stagedTeam(tx, env.pc.run.id, info.externalId);
  const mapped = staged ? mapItem('team', staged, env.map) : null;
  if (!mapped || 'skip' in mapped) return { held: false, changed: false };

  // A team that was never published is private and empty, as the write step left it: that is its base.
  const unpublished = here.base?.[UNPUBLISHED] === '1';
  const base: Base | null = unpublished
    ? { ...(here.base ?? {}), private: fingerprint(true), members: [] }
    : here.base;
  if (base) delete base[UNPUBLISHED];
  const members = mapped.sets.members ?? [];
  const decision = decideObject(
    { fields: { private: mapped.fields.private }, sets: { members } },
    { fields: { private: here.fields.private }, sets: { members: here.sets.members ?? [] } },
    base,
    env.policy,
  );
  if (decision.op === 'gone') return { held: false, changed: false };

  const targetPrivate =
    'private' in decision.set
      ? (decision.set.private as boolean)
      : (here.fields.private as boolean);
  // The private rule, again: whoever is going in a team that is private on either side must be able to join one.
  const pending: string[] = [];
  let adds = decision.sets.members?.add ?? [];
  if (targetPrivate) {
    const allowed = adds.filter((id) => plansByMember.get(id)?.mayJoinPrivate === true);
    for (const id of adds)
      if (!allowed.includes(id)) pending.push(plansByMember.get(id)?.name ?? id);
    adds = allowed;
  }
  const removes = decision.sets.members?.remove ?? [];
  const after = new Set(here.sets.members ?? []);
  for (const id of removes) after.delete(id);
  for (const id of adds) after.add(id);

  // Who will see it here, from the people as they are now.
  const people = await loadHereMembers(tx, w);
  const roles = new Map(people.map((m) => [m.id, m.role]));
  const active = new Map(
    people.filter((m) => m.kind === 'person' && m.deactivatedAt === null).map((m) => [m.id, m]),
  );
  const viewers = teamViewers({ private: targetPrivate }, [...after], roles);
  const extra = [...viewers]
    .filter((id) => active.has(id) && !info.linearSees.has(id))
    .filter((id) => !confirmed.has(`${info.externalId}|${id}`));
  if (extra.length > 0) {
    env.notes.push(
      noteOf('exposure', 'blocker', 'team', {
        teamExternalId: info.externalId,
        identifier: info.key,
        data: { count: extra.length, changedSinceDryRun: true, atPublish: true },
      }),
    );
    await writeNotes(tx, env, env.notes.splice(0));
    return { held: true, changed: false };
  }

  const changedMembers = adds.length > 0 || removes.length > 0;
  const changedPrivacy = 'private' in decision.set;
  if (adds.length > 0)
    await tx
      .insert(teamMember)
      .values(adds.map((memberId) => ({ workspaceId: w, teamId: info.id, memberId })))
      .onConflictDoNothing();
  if (removes.length > 0)
    await tx
      .delete(teamMember)
      .where(
        and(
          eq(teamMember.workspaceId, w),
          eq(teamMember.teamId, info.id),
          inArray(teamMember.memberId, removes),
        ),
      );
  if (changedPrivacy)
    await tx
      .update(team)
      .set({ private: targetPrivate })
      .where(and(eq(team.workspaceId, w), eq(team.id, info.id)));

  const nextBase: Base = { ...decision.nextBase };
  delete nextBase[UNPUBLISHED];
  // A person who could not be put in yet is not in the base either, so the next run adds them once they can join.
  if (pending.length > 0) {
    const missing = new Set(adds);
    nextBase.members = sortedUnique(
      members.filter((id) => missing.has(id) || (here.sets.members ?? []).includes(id)),
    );
    for (const name of pending)
      env.notes.push(
        noteOf('private_membership_pending', 'warning', 'team', {
          teamExternalId: info.externalId,
          identifier: name,
          data: { atPublish: true },
        }),
      );
  }
  // The reference only when its base moved: a run that changes nothing writes nothing.
  if (JSON.stringify(canonicalBase(nextBase)) !== JSON.stringify(canonicalBase(here.base ?? {})))
    await writeRefs(tx, env, 'team', [
      { id: info.id, externalId: info.externalId, url: mapped.url, base: nextBase },
    ]);
  if (changedMembers || changedPrivacy || unpublished) bumpTeam(env, info.externalId, 'updated');
  env.counts.team.update += changedMembers || changedPrivacy ? 1 : 0;
  await writeNotes(tx, env, env.notes.splice(0));
  return { held: false, changed: changedMembers || changedPrivacy || unpublished };
}

export function createPublishPhase(options: PublishOptions = {}): Phase {
  return async function publishPhase(pc: PhaseContext): Promise<void> {
    const { orm } = pc;
    const saved = (pc.run.position as { publish?: PublishState }).publish;
    const state: PublishState = saved ?? {
      stage: 'teams',
      teams: [],
      held: [],
      changed: false,
      notified: false,
      afterSeq: 0,
      counts: emptyCounts(),
      perTeam: {},
    };
    const keep = (draft: PublishState, tx?: Tx) =>
      pc.save({ ...pc.run.position, publish: draft }, {}, tx);

    // The lookups come from what is stored now and the staged copy: the same input the write step used.
    const { map } = await loadMapContext(pc, 500);
    await options.afterContext?.();
    const workspaceId = pc.run.workspaceId;

    // Who the dry run confirmed as one more person who will see a team here.
    const [dry] = pc.run.dryRunId
      ? await orm
          .select({ summary: importRun.summary })
          .from(importRun)
          .where(eq(importRun.id, pc.run.dryRunId))
      : [];
    const confirmed = new Set<string>();
    for (const e of (dry?.summary as { exposure?: Exposure[] } | null)?.exposure ?? [])
      for (const x of e.extra) confirmed.add(`${e.teamExternalId}|${x.memberId}`);

    const plansByMember = new Map<string, PersonPlan>();
    for (const plan of map.people.values()) plansByMember.set(plan.memberId, plan);
    plansByMember.set(map.linearAuthor.memberId, map.linearAuthor);

    const env = (draft: PublishState, tx?: Tx): Env => {
      void tx;
      return {
        pc,
        map,
        workspaceId,
        policy: { conflicts: pc.options.conflicts },
        now: pc.now(),
        counts: draft.counts,
        afterCommit: [],
        notes: [],
        brake: { minimum: 20, fraction: 0.05 },
        perTeam: draft.perTeam,
      };
    };

    /** A transaction that is run again from its start when the database picks it as the victim of a deadlock. */
    const run = async (work: (tx: Tx, draft: PublishState, e: Env) => Promise<void>) => {
      for (let attempt = 1; ; attempt++) {
        const draft: PublishState = structuredClone(state);
        const e = env(draft);
        try {
          await orm.transaction(async (tx) => {
            await work(tx, draft, e);
            await keep(draft, tx);
          });
          Object.assign(state, draft);
          for (const after of e.afterCommit) await after();
          return;
        } catch (error) {
          if (attempt < 4 && isRetryable(error)) continue;
          throw error;
        }
      }
    };

    if (state.stage === 'teams') {
      const teams = [...map.teams.values()]
        .filter((t) => !t.blocked)
        .sort((a, b) => (a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0));
      for (const info of teams) {
        if (state.teams.includes(info.externalId)) continue;
        if (pc.signal.aborted) return;
        await run(async (tx, draft, e) => {
          const result = await publishTeam(tx, e, info, confirmed, plansByMember);
          draft.teams.push(info.externalId);
          if (result.held) draft.held.push(info.externalId);
          if (result.changed) draft.changed = true;
        });
        await options.afterTeam?.(info.externalId);
      }
      // One word to the bus, after the last commit of the teams: every open request is authorised again.
      if (state.changed && !state.notified && pc.accessBus) {
        pc.accessBus.accessChanged(workspaceId, 'all');
      }
      await run(async (_tx, draft) => {
        draft.notified = true;
        draft.stage = 'initiative';
        draft.afterSeq = 0;
      });
    }

    const held = new Set(state.held);
    for (const kind of ['initiative', 'view'] as const) {
      if (state.stage !== kind) continue;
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
              eq(importItem.kind, kind),
              gt(importItem.seq, state.afterSeq),
            ),
          )
          .orderBy(asc(importItem.seq))
          .limit(200);
        if (rows.length === 0) break;
        const items: SourceItem[] = rows.map((r) => ({
          externalId: r.externalId,
          teamExternalId: r.team,
          parentExternalId: r.parent,
          payload: r.payload,
        }));
        const last = rows[rows.length - 1]?.seq ?? state.afterSeq;
        await run(async (tx, draft, e) => {
          // What hangs on a team that stays unpublished waits with it.
          const wanted = items.filter((item) => {
            const owner = leadTeamOf(kind, item);
            if (owner && held.has(owner)) {
              e.counts[kind].found++;
              e.counts[kind].skipped++;
              e.notes.push(
                noteOf('reference_skipped', 'info', kind, {
                  teamExternalId: owner,
                  identifier: null,
                  data: { reason: 'team_not_published', id: item.externalId },
                }),
              );
              return false;
            }
            return true;
          });
          for (const part of chunk(wanted, 200)) await writeContainerBatch(tx, e, kind, part);
          await writeNotes(tx, e, e.notes.splice(0));
          draft.afterSeq = last;
        });
      }
      await run(async (_tx, draft) => {
        draft.stage = kind === 'initiative' ? 'view' : 'done';
        draft.afterSeq = 0;
      });
    }
  };
}

/** The team an initiative or a view is filed under, in the source. */
function leadTeamOf(kind: 'initiative' | 'view', item: SourceItem): string | null {
  if (kind === 'view') return item.teamExternalId;
  const lead = (item.payload as { leadTeam?: { id?: string } | null }).leadTeam;
  return lead?.id ?? item.teamExternalId;
}

export const publishPhase: Phase = createPublishPhase();
