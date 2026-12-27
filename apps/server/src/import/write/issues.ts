// Issues: the rows with their labels, subscribers, history and files, then (a second pass, once every issue is here) the
// parents, then the numbers of the teams. The only place of the import that inserts into `issue` and that raises the
// counter of a team: the numbers come from the source, and the team is held (`moving_from`) so that nobody can take one.
import { issue, issueActivity, issueLabel, issueSubscriber, team } from '@torch/shared/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { loadHere, lockRows } from '../here.ts';
import { mapItem } from '../map/index.ts';
import { mapIssueActivity } from '../map/objects.ts';
import { noteOf, type SourceItem } from '../map/types.ts';
import { decideObject, fingerprint } from '../merge.ts';
import { toColumns } from './columns.ts';
import {
  chunk,
  type Done,
  decideBatch,
  type Env,
  type Hooks,
  insertRows,
  lockTeams,
  type Planned,
  refsOf,
  writeFileRows,
  writeNotes,
  writeRefs,
} from './engine.ts';
import { dropUnusedFiles } from './files.ts';
import { changedHere, moveIssue, touchedHere } from './moves.ts';

export const BLOCK_ISSUES = 200;

type Place = { teamId: string; number: number };
const placeOf = (m: Done): Place => (m.fields as { place: Place }).place;

/** The parent is written by its own pass: it may be an issue of a later batch. Its base says "none" until then. */
const LEAVE = { fields: ['parentId'] } as const;

const hooks: Hooks = {
  teamIds: (m) => [placeOf(m).teamId],
  leave: LEAVE,
};

/** The teams the issues of a batch are in now, read before any lock: a move needs the old team locked too. */
async function currentTeams(tx: Tx, env: Env, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .selectDistinct({ teamId: issue.teamId })
    .from(issue)
    .where(and(eq(issue.workspaceId, env.workspaceId), inArray(issue.id, [...ids])));
  return rows.map((r) => r.teamId);
}

export async function writeIssueBatch(
  tx: Tx,
  env: Env,
  items: readonly SourceItem[],
): Promise<void> {
  const w = env.workspaceId;
  // The ids are known before the locks: the mapping is pure.
  const wanted = items
    .map((item) => mapItem('issue', item, env.map))
    .filter((m): m is Done => !!m && !('skip' in m))
    .map((m) => m.id);
  const { planned } = await decideBatch(tx, env, 'issue', items, hooks, async () =>
    currentTeams(tx, env, wanted),
  );

  const creates = planned.filter((p) => p.decision.op === 'create');
  // The one insert into `issue` of the import (the hold test names this file): in parts, far below the parameter limit.
  for (const part of chunk(creates, 500)) {
    await tx.insert(issue).values(
      part.map((p) => ({
        id: p.full.id,
        workspaceId: w,
        ...toColumns('issue', p.decision.set),
      })) as never,
    );
  }
  const labelRows: Record<string, unknown>[] = [];
  const subscriberRows: Record<string, unknown>[] = [];
  const history: Record<string, unknown>[] = [];
  const itemOf = new Map(items.map((i) => [i.externalId, i]));

  const trashing = planned
    .filter((p) => p.decision.op === 'update' && typeof p.decision.set.archivedAt === 'string')
    .map((p) => p.full.id);
  const touched = await touchedHere(tx, w, trashing);
  for (const p of planned) {
    keepOpenWhenEdited(env, p, touched);
    const { op } = p.decision;
    if (op === 'update') await updateIssue(tx, env, p);
    if (op !== 'create' && op !== 'update') continue;
    const teamId = placeOf(p.full).teamId;
    for (const labelId of p.decision.sets.labels?.add ?? [])
      labelRows.push({ workspaceId: w, teamId, issueId: p.full.id, labelId });
    for (const memberId of p.decision.sets.subscribers?.add ?? [])
      subscriberRows.push({ workspaceId: w, teamId, issueId: p.full.id, memberId });
    const dropLabels = p.decision.sets.labels?.remove ?? [];
    if (dropLabels.length > 0)
      await tx
        .delete(issueLabel)
        .where(
          and(
            eq(issueLabel.workspaceId, w),
            eq(issueLabel.issueId, p.full.id),
            inArray(issueLabel.labelId, dropLabels),
          ),
        );
    const dropSubscribers = p.decision.sets.subscribers?.remove ?? [];
    if (dropSubscribers.length > 0)
      await tx
        .delete(issueSubscriber)
        .where(
          and(
            eq(issueSubscriber.workspaceId, w),
            eq(issueSubscriber.issueId, p.full.id),
            inArray(issueSubscriber.memberId, dropSubscribers),
          ),
        );
    if (op === 'create') {
      const item = itemOf.get(p.full.externalId);
      const row = item ? mapIssueActivity(item, env.map) : null;
      if (row)
        history.push({
          workspaceId: w,
          teamId: row.teamId,
          issueId: row.issueId,
          actorId: null,
          client: row.client,
          clientName: null,
          type: row.type,
          fromValue: null,
          toValue: row.toValue,
          createdAt: new Date(row.createdAt),
        });
    } else {
      const fields = [
        ...Object.keys(p.decision.set),
        ...Object.entries(p.decision.sets)
          .filter(([, s]) => s.add.length > 0 || s.remove.length > 0)
          .map(([name]) => name),
      ].sort();
      history.push({
        workspaceId: w,
        teamId,
        issueId: p.full.id,
        actorId: null,
        client: 'import',
        clientName: null,
        type: 'issue.import_updated',
        fromValue: null,
        toValue: { fields },
        createdAt: env.now,
      });
    }
  }
  await insertRows(tx, issueLabel, labelRows, { doNothing: true });
  await insertRows(tx, issueSubscriber, subscriberRows, { doNothing: true });
  await insertRows(tx, issueActivity, history);

  await writeRefs(
    tx,
    env,
    'issue',
    refsOf(planned, (p) =>
      // The parent is not written yet: the base says what the row holds (none), so the pass that writes it is a plain take.
      p.decision.op === 'create'
        ? { ...p.decision.nextBase, parentId: fingerprint(null) }
        : p.decision.nextBase,
    ),
  );
  await writeFileRows(tx, env, planned);
  env.afterCommit.push(...(await dropUnusedFiles(tx, env, 'issue', 'description', planned)));
  await writeNotes(tx, env, env.notes.splice(0));
}

/**
 * A trashed issue is archived here only when nobody changed it here: the source putting it in the trash is not a reason
 * to hide what a person worked on. It is listed instead, at every run, and its base does not move.
 */
function keepOpenWhenEdited(env: Env, p: Planned, touched: ReadonlySet<string>): void {
  const { decision, here } = p;
  if (decision.op !== 'update' || !here) return;
  if (typeof decision.set.archivedAt !== 'string' || here.fields.archivedAt !== null) return;
  if (!changedHere(here) && !touched.has(p.full.id)) return;
  delete decision.set.archivedAt;
  const was = here.base?.archivedAt;
  if (was === undefined) delete decision.nextBase.archivedAt;
  else decision.nextBase.archivedAt = was;
  env.notes.push(
    noteOf('changed_here_gone_there', 'warning', 'issue', {
      teamExternalId: p.full.teamExternalId,
      identifier: env.map.issues.get(p.full.externalId)?.identifier ?? p.full.externalId,
      url: p.full.url,
      data: { id: p.full.id },
    }),
  );
  const changesSets = Object.values(decision.sets).some(
    (s) => s.add.length > 0 || s.remove.length > 0,
  );
  if (Object.keys(decision.set).length > 0 || changesSets) return;
  const counts = env.counts.issue;
  counts.update--;
  const same = JSON.stringify(decision.nextBase) === JSON.stringify(here.base ?? {});
  decision.op = same ? 'same' : 'rebase';
  counts.same++;
}

/** The columns an update changes. A change of place is a move: the children follow in the same statement. */
async function updateIssue(tx: Tx, env: Env, p: Planned): Promise<void> {
  const set = { ...p.decision.set };
  if ('place' in set) {
    await moveIssue(tx, env, p);
    return;
  }
  const columns = toColumns('issue', set);
  if (Object.keys(columns).length === 0) return;
  await tx
    .update(issue)
    .set(columns as never)
    .where(and(eq(issue.workspaceId, env.workspaceId), eq(issue.id, p.full.id)));
}

/** `parent_id` of the issue with this id: the loop check follows these upwards. */
async function wouldLoop(tx: Tx, w: string, issueId: string, parentId: string): Promise<boolean> {
  if (parentId === issueId) return true;
  const found = await tx.execute(sql`
    with recursive ancestors(id) as (
      select parent_id from issue where workspace_id = ${w} and id = ${parentId} and parent_id is not null
      union
      select i.parent_id from issue i join ancestors a on i.id = a.id
        where i.workspace_id = ${w} and i.parent_id is not null
    )
    select 1 from ancestors where id = ${issueId} limit 1`);
  return found.rows.length > 0;
}

/**
 * The second pass over the issues: parents. The workspace lock that serialises every change of a parent (the one
 * `updateIssue` takes) comes first, then the team and issue rows, as the services do. A parent that would make an issue its own
 * ancestor is not written and the line says so; which one of a loop loses its parent depends only on the order the
 * issues were staged in, so a run that is resumed breaks the same one.
 */
export async function writeParentBatch(
  tx: Tx,
  env: Env,
  items: readonly SourceItem[],
): Promise<void> {
  const w = env.workspaceId;
  const mapped = items
    .map((item) => mapItem('issue', item, env.map))
    .filter((m): m is Done => !!m && !('skip' in m));
  // The workspace lock that serialises parent changes comes BEFORE the team and row locks: every writer that takes both
  // takes them in this order (`update-issue.ts`), so a person's edit of a parent can never be the victim of a deadlock
  // with this batch; whoever comes second waits here and sees the first one's result.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${w}::text, 0))`);
  await lockTeams(tx, w, [
    ...mapped.map((m) => placeOf(m).teamId),
    ...(await currentTeams(
      tx,
      env,
      mapped.map((m) => m.id),
    )),
  ]);
  await lockRows(
    tx,
    w,
    'issue',
    mapped.map((m) => m.id),
  );
  const here = await loadHere(
    tx,
    w,
    'issue',
    mapped.map((m) => m.id),
  );
  const refs: {
    id: string;
    externalId: string;
    url: string | null;
    base: Record<string, string | string[]>;
  }[] = [];
  for (const m of mapped) {
    const row = here.get(m.id);
    if (!row) continue;
    const parent = (m.fields as { parentId: string | null }).parentId;
    const decision = decideObject(
      { fields: { parentId: parent }, sets: {} },
      { fields: { parentId: row.fields.parentId }, sets: {} },
      row.base,
      env.policy,
    );
    if (decision.op === 'same') continue;
    let nextBase = decision.nextBase;
    if (decision.op === 'update') {
      const target = decision.set.parentId as string | null;
      if (target !== null && (await wouldLoop(tx, w, m.id, target))) {
        // Left out: the base stays as it was, so the next run looks at it again.
        nextBase = row.base ?? {};
        env.notes.push(
          noteOf('reference_skipped', 'warning', 'issue', {
            teamExternalId: m.teamExternalId,
            identifier: env.map.issues.get(m.externalId)?.identifier ?? m.externalId,
            url: m.url,
            data: { field: 'parent', loop: true },
          }),
        );
      } else {
        await tx
          .update(issue)
          .set({ parentId: target })
          .where(and(eq(issue.workspaceId, w), eq(issue.id, m.id)));
      }
    }
    refs.push({ id: m.id, externalId: m.externalId, url: m.url, base: nextBase });
  }
  await writeRefs(tx, env, 'issue', refs);
  await writeNotes(tx, env, env.notes.splice(0));
}

/**
 * The counter of every team that came over: at least the highest number any issue of its key ever had in the source,
 * trash and previous identifiers included, so that the first issue made here after the hold ends cannot take a number
 * that was used. It only goes up: whatever the counter is already is kept. Two statements over the staged issues, however
 * many there are: a hundred thousand rows are read inside the database and only the largest numbers come out.
 */
export async function writeCounters(tx: Tx, env: Env): Promise<void> {
  const keys = new Map<string, string>();
  for (const t of env.map.teams.values()) if (!t.blocked) keys.set(t.externalId, t.key);
  const highest = new Map<string, number>();
  const raise = (key: string, n: number) => {
    if (Number.isFinite(n) && n > (highest.get(key) ?? 0)) highest.set(key, n);
  };
  const run = env.pc.run.id;
  const ofIdentifiers = await tx.execute<{ key: string; n: number }>(sql`
    select m[1] as key, max(m[2]::int) as n
      from (
        select regexp_match(x, '^([A-Z][A-Z0-9]*)-([0-9]{1,9})$') as m
          from (
            select payload ->> 'identifier' as x from import_item
             where run_id = ${run}::uuid and kind = 'issue'
            union all
            select jsonb_array_elements_text(payload -> 'previousIdentifiers') from import_item
             where run_id = ${run}::uuid and kind = 'issue'
               and jsonb_typeof(payload -> 'previousIdentifiers') = 'array'
          ) a
      ) b
     where m is not null
     group by m[1]`);
  for (const r of ofIdentifiers.rows) raise(r.key, Number(r.n));
  const ofNumbers = await tx.execute<{ team: string; n: number }>(sql`
    select team_external_id as team, max((payload ->> 'number')::int) as n
      from import_item
     where run_id = ${run}::uuid and kind = 'issue' and payload ->> 'number' ~ '^[0-9]{1,9}$'
     group by team_external_id`);
  for (const r of ofNumbers.rows) {
    const key = keys.get(r.team);
    if (key) raise(key, Number(r.n));
  }
  const mine = [...new Set(keys.values())];
  await lockTeams(
    tx,
    env.workspaceId,
    [...env.map.teams.values()].filter((t) => !t.blocked).map((t) => t.id),
  );
  for (const part of chunk(mine, 100)) {
    for (const key of part) {
      const n = highest.get(key) ?? 0;
      if (n === 0) continue;
      const needed = sql`greatest(${n}, coalesce((select max(i.number) from issue i where i.team_id = ${team.id}), 0))`;
      await tx
        .update(team)
        .set({ issueCounter: needed })
        .where(
          and(
            eq(team.workspaceId, env.workspaceId),
            eq(team.key, key),
            sql`${team.issueCounter} < ${needed}`,
          ),
        );
    }
  }
}
