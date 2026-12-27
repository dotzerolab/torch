// What a second run adds to writing: an issue that changed team moves with everything that hangs on it, and what the
// source no longer returns is archived here when nobody changed it here, and only listed when somebody did.
import { comment, commentEdit, importNote, issue, issueActivity } from '@torch/shared/db/schema';
import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { type HereEntry, loadHere, lockRows, SOURCE } from '../here.ts';
import { noteOf } from '../map/types.ts';
import { fingerprint } from '../merge.ts';
import { toColumns } from './columns.ts';
import {
  bumpTeam,
  chunk,
  type Env,
  lockTeams,
  type Planned,
  writeNotes,
  writeRefs,
} from './engine.ts';
import { embedIds, releaseFiles } from './files.ts';
import type { Drive } from './phase.ts';

/** A team with more than this many issues missing, and more than this share of them, is not archived from. */
export type Brake = { minimum: number; fraction: number };
export const BRAKE: Brake = { minimum: 20, fraction: 0.05 };

/** Fields that say nothing about what a person did here: the order on a board and the time of the last edit. */
const NOT_A_CHANGE = new Set(['sortOrder', 'updatedAt', 'archivedAt']);

/** Did anybody change this row here since the run that wrote it? A row with no base is never safe to touch. */
export function changedHere(here: HereEntry): boolean {
  if (here.base === null) return true;
  for (const [key, was] of Object.entries(here.base)) {
    if (NOT_A_CHANGE.has(key)) continue;
    if (Array.isArray(was)) {
      const now = [...(here.sets[key] ?? [])].sort();
      if (JSON.stringify(now) !== JSON.stringify(was)) return true;
    } else if (key in here.fields && fingerprint(here.fields[key]) !== was) {
      return true;
    }
  }
  return false;
}

/**
 * Of these issues, the ones something hangs on that no import brought: a comment, a link or a relation without a
 * reference of the source, an attachment, a sub-issue made here, a handoff that names it. A person worked on such an
 * issue even if they never edited its own fields, so "nobody touched it here" is false for it.
 */
export async function touchedHere(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const noRef = (table: string, subject: string) =>
    sql.raw(
      `not exists (select 1 from external_ref r where r.workspace_id = ${table}.workspace_id and r.source = '${SOURCE}' and r.subject_type = '${subject}' and r.subject_id = ${table}.id)`,
    );
  for (const part of chunk([...ids], 1000)) {
    const list = sql.join(
      part.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const found = await tx.execute<{ id: string }>(sql`
      select i.id from issue i
       where i.workspace_id = ${workspaceId} and i.id in (${list}) and (
         exists (select 1 from comment where comment.workspace_id = i.workspace_id and comment.issue_id = i.id and ${noRef('comment', 'comment')})
         or exists (select 1 from attachment a where a.workspace_id = i.workspace_id and a.issue_id = i.id)
         or exists (select 1 from issue_link where issue_link.workspace_id = i.workspace_id and issue_link.issue_id = i.id and ${noRef('issue_link', 'link')})
         or exists (select 1 from issue_relation where issue_relation.workspace_id = i.workspace_id
              and (issue_relation.issue_id = i.id or issue_relation.related_issue_id = i.id) and ${noRef('issue_relation', 'relation')})
         or exists (select 1 from issue c where c.workspace_id = i.workspace_id and c.parent_id = i.id and ${noRef('c', 'issue')})
         or exists (select 1 from handoff h where h.workspace_id = i.workspace_id and h.issue_id = i.id))`);
    for (const r of found.rows) out.add(r.id);
  }
  return out;
}

const columnName = (name: string): string => {
  const column = (getTableColumns(issue) as Record<string, { name: string }>)[name];
  if (!column) throw new Error(`issue has no column ${name}`);
  return column.name;
};

/**
 * Moves an issue to another team, in ONE statement: the issue and every row that carries its team change together.
 * Their foreign keys name the team and are checked at the end of the statement, so the statement passes where two
 * separate updates would fail. The number, the state and the cycle belong to the team too: the state and the cycle of
 * the old team cannot stay, so the source's are taken even where a person had changed them here (and a line says so).
 */
export async function moveIssue(tx: Tx, env: Env, p: Planned): Promise<void> {
  const w = env.workspaceId;
  const id = p.full.id;
  const full = p.full.fields as {
    place: { teamId: string; number: number };
    state: unknown;
    cycleId: string | null;
  };
  const set: Record<string, unknown> = { ...p.decision.set };
  const here = p.here?.fields as { cycleId: string | null } | undefined;
  const identifier = env.map.issues.get(p.full.externalId)?.identifier ?? p.full.externalId;
  const line = (field: string, reason: string, extra: Record<string, string | null> = {}) =>
    noteOf('conflict', 'warning', 'issue', {
      teamExternalId: p.full.teamExternalId,
      identifier,
      url: p.full.url,
      data: { field, reason, id: id, ...extra },
    });
  if (!('state' in set)) {
    set.state = full.state;
    env.notes.push(line('state', 'moved_to_another_team'));
  }
  if (!('cycleId' in set) && here && here.cycleId !== null) {
    // The cycle of the old team cannot stay. When somebody here chose it (it is not the one the import wrote), the line says so.
    set.cycleId = full.cycleId;
    const base = p.here?.base?.cycleId;
    if (typeof base !== 'string' || base !== fingerprint(here.cycleId))
      env.notes.push(line('cycleId', 'moved_to_another_team'));
  }

  const to = full.place.teamId;
  // A label of a team fits that team only: the ones people here put on the issue from its old team go, with a line each.
  const dropped = await tx.execute<{ name: string }>(sql`
    delete from issue_label il using label l
     where il.workspace_id = ${w} and il.issue_id = ${id} and l.workspace_id = il.workspace_id and l.id = il.label_id
       and l.team_id is not null and l.team_id <> ${to}
    returning l.name`);
  for (const row of dropped.rows)
    env.notes.push(line('labels', 'label_of_old_team', { label: row.name }));
  const assignments = Object.entries(toColumns('issue', set)).map(
    ([name, value]) => sql`${sql.identifier(columnName(name))} = ${value}`,
  );
  const children = [
    'issue_label',
    'issue_subscriber',
    'issue_link',
    'issue_activity',
    'comment',
    'comment_edit',
    'attachment',
  ];
  const updates = children.map(
    (table, i) =>
      sql`c${sql.raw(String(i))} as (update ${sql.identifier(table)} set team_id = ${to} where workspace_id = ${w} and issue_id = ${id})`,
  );
  await tx.execute(sql`
    with moved as (
      update issue set ${sql.join(assignments, sql`, `)} where workspace_id = ${w} and id = ${id} returning id
    ), ${sql.join(updates, sql`, `)},
    r1 as (update issue_relation set team_id = ${to} where workspace_id = ${w} and issue_id = ${id}),
    r2 as (update issue_relation set related_team_id = ${to} where workspace_id = ${w} and related_issue_id = ${id})
    select 1`);
}

// ---- what the source no longer returns

type Missing = { externalId: string; id: string };

/** One page of the scan: far below the bound of a statement, and the plans stay small whatever the tables hold. */
const PAGE = 2000;
/** Rows archived or removed in one transaction. */
const APPLY = 500;

type Reader = { execute: Tx['execute'] };

/** The ids of `kind` among `externals` that this run staged and that are live (neither archived nor trashed). */
async function stagedLive(
  db: Reader,
  runId: string,
  kind: 'issue' | 'comment',
  externals: readonly string[],
  liveOnly: boolean,
): Promise<Set<string>> {
  if (externals.length === 0) return new Set();
  const rows = await db.execute<{ external_id: string }>(sql`
    select it.external_id from import_item it
     where it.run_id = ${runId}::uuid and it.kind = ${kind}
       and it.external_id = any(array(select jsonb_array_elements_text(${JSON.stringify(externals)}::jsonb)))
       ${
         liveOnly
           ? sql`and it.payload ->> 'archivedAt' is null and it.payload ->> 'trashed' is distinct from 'true'`
           : sql``
       }`);
  return new Set(rows.rows.map((r) => r.external_id));
}

type Page = { externalId: string; id: string; archived?: boolean; issueExternal?: string }[];

/**
 * The references of one kind of a team, a page at a time in the order of their ids in the source: the page is read, then
 * what belongs to the team is looked up by id. Every statement is a short one over a page, so no plan depends on the
 * statistics of tables that were just filled.
 */
async function* pages(
  db: Reader,
  env: Env,
  teamId: string,
  type: 'issue' | 'comment',
): AsyncGenerator<Page> {
  let after = '';
  for (;;) {
    const page = await db.execute<{ external_id: string; subject_id: string }>(sql`
      select external_id, subject_id from external_ref
       where workspace_id = ${env.workspaceId} and source = ${SOURCE} and subject_type = ${type}
         and external_id > ${after}
       order by external_id limit ${PAGE}`);
    if (page.rows.length === 0) return;
    after = (page.rows[page.rows.length - 1] as { external_id: string }).external_id;
    const ids = JSON.stringify(page.rows.map((r) => r.subject_id));
    const own =
      type === 'issue'
        ? await db.execute<{
            id: string;
            archived: boolean;
            issue_external: string | null;
          }>(sql`
            select i.id, (i.archived_at is not null) as archived, null::text as issue_external from issue i
             where i.workspace_id = ${env.workspaceId} and i.team_id = ${teamId}
               and i.id = any(array(select (jsonb_array_elements_text(${ids}::jsonb))::uuid))`)
        : await db.execute<{
            id: string;
            archived: boolean;
            issue_external: string | null;
          }>(sql`
            select c.id, false as archived, ri.external_id as issue_external from comment c
              join external_ref ri on ri.workspace_id = c.workspace_id and ri.subject_type = 'issue'
               and ri.subject_id = c.issue_id and ri.source = ${SOURCE}
             where c.workspace_id = ${env.workspaceId} and c.team_id = ${teamId} and c.deleted_at is null
               and c.id = any(array(select (jsonb_array_elements_text(${ids}::jsonb))::uuid))`);
    const byId = new Map(own.rows.map((r) => [r.id, r]));
    yield page.rows.flatMap((r) => {
      const o = byId.get(r.subject_id);
      return o
        ? [
            {
              externalId: r.external_id,
              id: r.subject_id,
              archived: o.archived,
              ...(o.issue_external ? { issueExternal: o.issue_external } : {}),
            },
          ]
        : [];
    });
  }
}

/** What a team holds from the source, and what of it the source no longer returns. */
async function scan(
  db: Reader,
  env: Env,
  teamId: string,
  type: 'issue' | 'comment',
): Promise<{ total: number; missing: Missing[] }> {
  let total = 0;
  const missing: Missing[] = [];
  for await (const page of pages(db, env, teamId, type)) {
    total += page.length;
    const staged = await stagedLive(
      db,
      env.pc.run.id,
      type,
      page.map((p) => p.externalId),
      false,
    );
    // A comment goes only when its issue is still there and live in the source: the source archives closed issues on its
    // own and may not return what they hold, so an archived or trashed issue says nothing about its comments.
    const liveIssues =
      type === 'comment'
        ? await stagedLive(
            db,
            env.pc.run.id,
            'issue',
            [...new Set(page.flatMap((p) => (p.issueExternal ? [p.issueExternal] : [])))],
            true,
          )
        : new Set<string>();
    for (const p of page) {
      if (staged.has(p.externalId)) continue;
      // An issue an earlier run archived is not missing again: the brake counts what is still to do.
      if (p.archived) continue;
      if (type === 'comment' && !(p.issueExternal && liveIssues.has(p.issueExternal))) continue;
      missing.push({ externalId: p.externalId, id: p.id });
    }
  }
  return { total, missing };
}

/** Teams for which the reading says fewer issues came than the source holds: nothing of them is taken away. */
const shortTeams = async (
  tx: Reader & { select: Tx['select'] },
  env: Env,
): Promise<Set<string>> => {
  const rows = await tx
    .select({ team: importNote.teamExternalId })
    .from(importNote)
    .where(and(eq(importNote.runId, env.pc.run.id), eq(importNote.code, 'count_mismatch')));
  return new Set(rows.flatMap((r) => (r.team ? [r.team] : [])));
};

const overBrake = (brake: Brake, missing: number, total: number): boolean =>
  missing > brake.minimum && missing > total * brake.fraction;

/** Archives what nobody touched here, lists what somebody did. Under the team lock, on rows read again. */
async function archiveIssues(
  tx: Tx,
  env: Env,
  t: { id: string; key: string; externalId: string },
  chunkOf: readonly Missing[],
): Promise<void> {
  const w = env.workspaceId;
  const ids = chunkOf.map((m) => m.id);
  await lockTeams(tx, w, [t.id]);
  await lockRows(tx, w, 'issue', ids);
  const here = await loadHere(tx, w, 'issue', ids);
  const touched = await touchedHere(tx, w, ids);
  const archive: Missing[] = [];
  for (const m of chunkOf) {
    const row = here.get(m.id);
    if (!row || row.fields.archivedAt !== null) continue;
    if (changedHere(row) || touched.has(m.id)) {
      const place = row.fields.place as { number: number };
      env.notes.push(
        noteOf('changed_here_gone_there', 'warning', 'issue', {
          teamExternalId: t.externalId,
          identifier: `${t.key}-${place.number}`,
          data: { id: m.id },
        }),
      );
    } else archive.push(m);
  }
  if (archive.length > 0) {
    const at = env.now;
    await tx
      .update(issue)
      .set({ archivedAt: at })
      .where(
        and(
          eq(issue.workspaceId, w),
          inArray(
            issue.id,
            archive.map((m) => m.id),
          ),
        ),
      );
    await tx.insert(issueActivity).values(
      archive.map((m) => ({
        workspaceId: w,
        teamId: t.id,
        issueId: m.id,
        actorId: null,
        client: 'import' as const,
        clientName: null,
        type: 'issue.import_updated',
        fromValue: null,
        toValue: { fields: ['archivedAt'] },
        createdAt: at,
      })),
    );
    // What the source said when this issue went: it is archived there too, so a return from the trash is a change.
    await writeRefs(
      tx,
      env,
      'issue',
      archive.map((m) => ({
        id: m.id,
        externalId: m.externalId,
        url: null,
        base: { ...(here.get(m.id)?.base ?? {}), archivedAt: fingerprint(at.toISOString()) },
      })),
    );
    env.counts.issue.update += archive.length;
    bumpTeam(env, t.externalId, 'updated', archive.length);
  }
}

/** A deleted comment keeps its place in the thread and loses its text, its reactions and its history of edits. */
async function tombstoneComments(
  tx: Tx,
  env: Env,
  t: { id: string; externalId: string },
  chunkOf: readonly Missing[],
): Promise<void> {
  const w = env.workspaceId;
  const ids = chunkOf.map((m) => m.id);
  await lockTeams(tx, w, [t.id]);
  await lockRows(tx, w, 'comment', ids);
  const here = await loadHere(tx, w, 'comment', ids);
  const tombstones: string[] = [];
  const files = new Set<string>();
  for (const m of chunkOf) {
    const row = here.get(m.id);
    if (!row || row.fields.deletedAt !== null) continue;
    if (changedHere(row)) {
      env.notes.push(
        noteOf('changed_here_gone_there', 'warning', 'comment', {
          teamExternalId: t.externalId,
          identifier: m.externalId,
          data: { id: m.id },
        }),
      );
      continue;
    }
    tombstones.push(m.id);
    for (const f of embedIds(row.fields.body)) files.add(f);
  }
  if (tombstones.length === 0) return;
  await tx
    .delete(commentEdit)
    .where(and(eq(commentEdit.workspaceId, w), inArray(commentEdit.commentId, tombstones)));
  await tx
    .update(comment)
    .set({ body: '', reactions: {}, deletedAt: env.now })
    .where(and(eq(comment.workspaceId, w), inArray(comment.id, tombstones)));
  env.afterCommit.push(...(await releaseFiles(tx, env, [...files])));
  env.counts.comment.update += tombstones.length;
  bumpTeam(env, t.externalId, 'updated', tombstones.length);
}

/**
 * What the source does not return any more, team by team. An issue that was imported and is not staged is archived here
 * when nobody touched it here, and listed when somebody did; a comment becomes a deleted comment on the same condition.
 * Two brakes keep a key that lost access from emptying a team (everything looks gone then): more than `brake.minimum` and
 * more than `brake.fraction` of what the team holds, for issues and for comments each; and a team the reading found
 * short of what the source says it holds loses nothing at all. Both only list.
 *
 * It is many transactions, because the scan of a team that holds a hundred thousand comments is far over the bound of one:
 * the scan reads a page at a time, and what it finds is applied in chunks, each under the lock of the team on rows read
 * again. A run stopped in the middle of a team scans it again and finds the rest; what was done is not found twice.
 */
export async function driveMissing(drive: Drive): Promise<void> {
  const { orm, state, pc } = drive;
  const read = drive.env();
  const teams = [...read.map.teams.values()]
    .filter((t) => !t.blocked)
    .sort((a, b) => (a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0));
  const short = await shortTeams(orm as never, read);
  for (let at = state.afterSeq; at < teams.length; at = state.afterSeq) {
    if (pc.signal.aborted) return;
    const t = teams[at] as (typeof teams)[number];
    const issues = await scan(orm as never, read, t.id, 'issue');
    const comments = await scan(orm as never, read, t.id, 'comment');
    const why = (missing: number, total: number) =>
      short.has(t.externalId)
        ? 'count_mismatch'
        : overBrake(read.brake, missing, total)
          ? 'brake'
          : null;
    const issuesWhy = why(issues.missing.length, issues.total);
    const commentsWhy = why(comments.missing.length, comments.total);

    for (const [kind, found, reason] of [
      ['issue', issues, issuesWhy],
      ['comment', comments, commentsWhy],
    ] as const) {
      if (!reason || found.missing.length === 0) continue;
      await drive.batch(async (tx, env) => {
        env.notes.push(
          noteOf('missing_too_many', 'warning', kind, {
            teamExternalId: t.externalId,
            identifier: t.key,
            data: { missing: found.missing.length, total: found.total, reason },
          }),
        );
        await writeNotes(tx, env, env.notes.splice(0));
      });
    }
    for (const [kind, found, reason] of [
      ['issue', issues, issuesWhy],
      ['comment', comments, commentsWhy],
    ] as const) {
      if (reason) continue;
      for (const part of chunk(found.missing, APPLY)) {
        if (pc.signal.aborted) return;
        await drive.batch(async (tx, env) => {
          if (kind === 'issue') await archiveIssues(tx, env, t, part);
          else await tombstoneComments(tx, env, t, part);
          await writeNotes(tx, env, env.notes.splice(0));
        });
      }
    }
    await drive.batch(async (_tx, _env, draft) => {
      draft.afterSeq = at + 1;
    });
  }
}
