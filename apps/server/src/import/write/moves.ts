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

const missingIssues = async (tx: Tx, env: Env, teamId: string): Promise<Missing[]> => {
  const rows = await tx.execute<{ external_id: string; subject_id: string }>(sql`
    select r.external_id, r.subject_id
      from external_ref r
      join issue i on i.workspace_id = r.workspace_id and i.id = r.subject_id
     where r.workspace_id = ${env.workspaceId} and r.source = ${SOURCE} and r.subject_type = 'issue'
       and i.team_id = ${teamId}
       and not exists (
         select 1 from import_item it
          where it.run_id = ${env.pc.run.id} and it.kind = 'issue' and it.external_id = r.external_id)`);
  return rows.rows.map((r) => ({ externalId: r.external_id, id: r.subject_id }));
};

const importedIssues = async (tx: Tx, env: Env, teamId: string): Promise<number> => {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n
      from external_ref r
      join issue i on i.workspace_id = r.workspace_id and i.id = r.subject_id
     where r.workspace_id = ${env.workspaceId} and r.source = ${SOURCE} and r.subject_type = 'issue'
       and i.team_id = ${teamId}`);
  return rows.rows[0]?.n ?? 0;
};

/** The comments of staged issues that the source no longer returns and nobody has deleted here. */
const missingComments = async (tx: Tx, env: Env, teamId: string): Promise<Missing[]> => {
  const rows = await tx.execute<{ external_id: string; subject_id: string }>(sql`
    select r.external_id, r.subject_id
      from external_ref r
      join comment c on c.workspace_id = r.workspace_id and c.id = r.subject_id
      join external_ref ri on ri.workspace_id = c.workspace_id and ri.subject_type = 'issue' and ri.subject_id = c.issue_id
     where r.workspace_id = ${env.workspaceId} and r.source = ${SOURCE} and r.subject_type = 'comment'
       and c.team_id = ${teamId} and c.deleted_at is null
       and exists (
         select 1 from import_item iti
          where iti.run_id = ${env.pc.run.id} and iti.kind = 'issue' and iti.external_id = ri.external_id
            and iti.payload ->> 'archivedAt' is null
            and iti.payload ->> 'trashed' is distinct from 'true')
       and not exists (
         select 1 from import_item it
          where it.run_id = ${env.pc.run.id} and it.kind = 'comment' and it.external_id = r.external_id)`);
  return rows.rows.map((r) => ({ externalId: r.external_id, id: r.subject_id }));
};

const importedComments = async (tx: Tx, env: Env, teamId: string): Promise<number> => {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n
      from external_ref r
      join comment c on c.workspace_id = r.workspace_id and c.id = r.subject_id
     where r.workspace_id = ${env.workspaceId} and r.source = ${SOURCE} and r.subject_type = 'comment'
       and c.team_id = ${teamId} and c.deleted_at is null`);
  return rows.rows[0]?.n ?? 0;
};

/** Teams for which the reading says fewer issues came than the source holds: nothing of them is taken away. */
const shortTeams = async (tx: Tx, env: Env): Promise<Set<string>> => {
  const rows = await tx
    .select({ team: importNote.teamExternalId })
    .from(importNote)
    .where(and(eq(importNote.runId, env.pc.run.id), eq(importNote.code, 'count_mismatch')));
  return new Set(rows.flatMap((r) => (r.team ? [r.team] : [])));
};

const overBrake = (brake: Brake, missing: number, total: number): boolean =>
  missing > brake.minimum && missing > total * brake.fraction;

/**
 * What the source does not return any more, team by team. An issue that was imported and is not staged is archived here
 * when nobody changed it here, and listed when somebody did; a comment becomes a deleted comment on the same condition.
 * The brake: a team with more than `BRAKE.minimum` issues missing and more than `BRAKE.fraction` of its imported issues
 * archives nothing (a key that lost access makes everything look gone) and the report says why. A team that this run did
 * not read at all is not looked at.
 */
export async function writeMissing(tx: Tx, env: Env): Promise<void> {
  const w = env.workspaceId;
  const teams = [...env.map.teams.values()].filter((t) => !t.blocked);
  if (teams.length === 0) return;
  await lockTeams(
    tx,
    w,
    teams.map((t) => t.id),
  );
  const after: (() => Promise<void>)[] = [];
  const short = await shortTeams(tx, env);
  const brake = env.brake;
  for (const t of teams) {
    const missing = await missingIssues(tx, env, t.id);
    const total = await importedIssues(tx, env, t.id);
    const gone = await missingComments(tx, env, t.id);
    const totalComments = await importedComments(tx, env, t.id);
    // A team the reading found short of what Linear says it holds loses nothing, neither issues nor comments: what
    // looks gone may only not have been returned. Listed, so the owner sees what would have been taken away.
    const reason = short.has(t.externalId)
      ? 'count_mismatch'
      : overBrake(brake, missing.length, total)
        ? 'brake'
        : null;
    const commentReason = short.has(t.externalId)
      ? 'count_mismatch'
      : overBrake(brake, gone.length, totalComments)
        ? 'brake'
        : null;
    if (reason && missing.length > 0)
      env.notes.push(
        noteOf('missing_too_many', 'warning', 'issue', {
          teamExternalId: t.externalId,
          identifier: t.key,
          data: { missing: missing.length, total, reason },
        }),
      );
    if (commentReason && gone.length > 0)
      env.notes.push(
        noteOf('missing_too_many', 'warning', 'comment', {
          teamExternalId: t.externalId,
          identifier: t.key,
          data: { missing: gone.length, total: totalComments, reason: commentReason },
        }),
      );
    if (!reason && missing.length > 0) {
      const ids = missing.map((m) => m.id);
      await lockRows(tx, w, 'issue', ids);
      const here = await loadHere(tx, w, 'issue', ids);
      const archive: Missing[] = [];
      const touched = await touchedHere(tx, w, ids);
      for (const m of missing) {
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
        const archiveIds = archive.map((m) => m.id);
        await tx
          .update(issue)
          .set({ archivedAt: at })
          .where(and(eq(issue.workspaceId, w), inArray(issue.id, archiveIds)));
        await tx.insert(issueActivity).values(
          archive.map((m) => ({
            workspaceId: w,
            teamId: t.id,
            issueId: m.id,
            actorId: null,
            client: 'import' as const,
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

    if (!commentReason && gone.length > 0) {
      const ids = gone.map((m) => m.id);
      await lockRows(tx, w, 'comment', ids);
      const here = await loadHere(tx, w, 'comment', ids);
      const tombstones: string[] = [];
      const files = new Set<string>();
      for (const m of gone) {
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
      if (tombstones.length > 0) {
        await tx
          .delete(commentEdit)
          .where(and(eq(commentEdit.workspaceId, w), inArray(commentEdit.commentId, tombstones)));
        await tx
          .update(comment)
          .set({ body: '', reactions: {}, deletedAt: env.now })
          .where(and(eq(comment.workspaceId, w), inArray(comment.id, tombstones)));
        after.push(...(await releaseFiles(tx, env, [...files])));
        env.counts.comment.update += tombstones.length;
        bumpTeam(env, t.externalId, 'updated', tombstones.length);
      }
    }
  }
  env.afterCommit.push(...after);
  await writeNotes(tx, env, env.notes.splice(0));
}
