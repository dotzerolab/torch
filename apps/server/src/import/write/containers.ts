// Teams, states, labels, cycles, projects, milestones, project updates, documents and templates: everything an issue
// hangs on. Written under the rule of `engine.ts` (locks, decide again, write with the reference). Nothing here is
// visible to anybody: a new team is private with no members until it is published, and a project or a document is seen
// through its teams.
//
// What this step leaves to publishing, on purpose: the visibility of a team and its members (a team must never be public
// for a moment on the way to private), initiatives and views (they would be seen at once).
import {
  cycle,
  cycleDay,
  document,
  initiative,
  initiativeProject,
  issueTemplate,
  label,
  project,
  projectMember,
  projectMilestone,
  projectTeam,
  projectUpdate,
  savedView,
  team,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import type { ImportKind } from '@torch/shared/import-access';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Tx } from '../../db.ts';
import { UNPUBLISHED } from '../here.ts';
import type { SourceItem } from '../map/types.ts';
import { noteOf } from '../map/types.ts';
import { decideObject } from '../merge.ts';
import { toColumns } from './columns.ts';
import {
  type Done,
  decideBatch,
  type Env,
  type Hooks,
  insertRows,
  type Planned,
  refsOf,
  writeFileRows,
  writeNotes,
  writeRefs,
} from './engine.ts';
import { dropUnusedFiles } from './files.ts';

type Handler = {
  table: PgTable;
  hooks: Hooks;
  /** Columns a create has that the fields do not say, or that differ from them. */
  createColumns?(p: Planned): Record<string, unknown>;
  /** The base a create keeps, when it is not the one of the decision. */
  createBase?(p: Planned): Record<string, string | string[]>;
  /** Changes the rows of the creates before they go in (a name that is taken, say). */
  prepare?(tx: Tx, env: Env, creates: Planned[]): Promise<void>;
  afterWrite?(tx: Tx, env: Env, planned: Planned[]): Promise<void>;
};

const teamOfFields = (mapped: Done): string[] => {
  const id = (mapped.fields as { teamId?: string | null }).teamId;
  return id ? [id] : [];
};

/**
 * Tightening goes first: what only makes a team harder to reach is done when the team is written, before any state,
 * label or issue of it, so a new issue is never readable for even a moment by somebody who may no longer see the team.
 * That is closing a team the rule says to close, and taking out the people the source took out. The rule is the one of
 * publishing, decided on `private` and on the members alone, on the row read under the lock: a team that is private in
 * the source and was opened here, with nothing changed in the source, stays open. Opening a team and putting people in it
 * is never done here: it waits for publishing, which also does it last. Who may read a team changed for everybody, so the
 * bus is told after the commit.
 */
async function tightenTeams(tx: Tx, env: Env, planned: Planned[]): Promise<void> {
  const w = env.workspaceId;
  let changed = false;
  for (const p of planned) {
    // A team that was never published is private and empty already: there is nothing to tighten.
    if (!p.here || p.here.base?.[UNPUBLISHED] === '1') continue;
    const rule = decideObject(
      {
        fields: { private: (p.full.fields as { private?: boolean }).private },
        sets: { members: p.full.sets.members ?? [] },
      },
      { fields: { private: p.here.fields.private }, sets: { members: p.here.sets.members ?? [] } },
      p.here.base,
      env.policy,
    );
    if (rule.op === 'gone') continue;
    if (rule.set.private === true) {
      await tx
        .update(team)
        .set({ private: true })
        .where(and(eq(team.workspaceId, w), eq(team.id, p.full.id)));
      changed = true;
    }
    const leaving = rule.sets.members?.remove ?? [];
    if (leaving.length > 0) {
      await tx
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.workspaceId, w),
            eq(teamMember.teamId, p.full.id),
            inArray(teamMember.memberId, leaving),
          ),
        );
      changed = true;
    }
  }
  const bus = env.pc.accessBus;
  if (changed && bus) env.afterCommit.push(async () => bus.accessChanged(w, 'all'));
}

/** The projects of an initiative, in rows of their own. */
async function initiativeSets(tx: Tx, env: Env, planned: Planned[]): Promise<void> {
  const w = env.workspaceId;
  const adds: Record<string, unknown>[] = [];
  for (const p of planned) {
    if (p.decision.op !== 'create' && p.decision.op !== 'update') continue;
    const id = p.full.id;
    for (const projectId of p.decision.sets.projects?.add ?? [])
      adds.push({ workspaceId: w, initiativeId: id, projectId });
    const drop = p.decision.sets.projects?.remove ?? [];
    if (drop.length > 0)
      await tx
        .delete(initiativeProject)
        .where(
          and(
            eq(initiativeProject.workspaceId, w),
            eq(initiativeProject.initiativeId, id),
            inArray(initiativeProject.projectId, drop),
          ),
        );
  }
  await insertRows(tx, initiativeProject, adds, { doNothing: true });
}

/** The sets a project keeps in rows of their own. */
async function projectSets(tx: Tx, env: Env, planned: Planned[]): Promise<void> {
  const w = env.workspaceId;
  const adds = { teams: [] as Record<string, unknown>[], members: [] as Record<string, unknown>[] };
  for (const p of planned) {
    if (p.decision.op !== 'create' && p.decision.op !== 'update') continue;
    const id = p.full.id;
    for (const teamId of p.decision.sets.teams?.add ?? [])
      adds.teams.push({ workspaceId: w, projectId: id, teamId });
    for (const memberId of p.decision.sets.members?.add ?? [])
      adds.members.push({ workspaceId: w, projectId: id, memberId });
    const dropTeams = p.decision.sets.teams?.remove ?? [];
    if (dropTeams.length > 0)
      await tx
        .delete(projectTeam)
        .where(
          and(
            eq(projectTeam.workspaceId, w),
            eq(projectTeam.projectId, id),
            inArray(projectTeam.teamId, dropTeams),
          ),
        );
    const dropMembers = p.decision.sets.members?.remove ?? [];
    if (dropMembers.length > 0)
      await tx
        .delete(projectMember)
        .where(
          and(
            eq(projectMember.workspaceId, w),
            eq(projectMember.projectId, id),
            inArray(projectMember.memberId, dropMembers),
          ),
        );
  }
  await insertRows(tx, projectTeam, adds.teams, { doNothing: true });
  await insertRows(tx, projectMember, adds.members, { doNothing: true });
}

type Day = {
  day: string;
  scopeCount: number;
  scopePoints: number;
  completedCount: number;
  completedPoints: number;
};

async function cycleDays(tx: Tx, env: Env, planned: Planned[]): Promise<void> {
  const rows: Record<string, unknown>[] = [];
  for (const p of planned) {
    const changed = p.decision.op === 'create' || 'days' in p.decision.set;
    if (!changed) continue;
    const fields = p.full.fields as { teamId: string; days: Day[] };
    if (p.decision.op === 'update')
      await tx
        .delete(cycleDay)
        .where(and(eq(cycleDay.workspaceId, env.workspaceId), eq(cycleDay.cycleId, p.full.id)));
    for (const d of fields.days)
      rows.push({
        workspaceId: env.workspaceId,
        teamId: fields.teamId,
        cycleId: p.full.id,
        day: d.day,
        scopeCount: d.scopeCount,
        scopePoints: d.scopePoints,
        completedCount: d.completedCount,
        completedPoints: d.completedPoints,
      });
  }
  await insertRows(tx, cycleDay, rows, { doNothing: true });
}

/**
 * A label of the workspace or of a team cannot share its name with another of the same scope that is still in use. A
 * name taken by something that was here before the import gets ` (Linear)` after it, so the import never fails on a
 * name and never merges two labels that only look alike.
 */
async function freeLabelNames(tx: Tx, env: Env, creates: Planned[]): Promise<void> {
  if (creates.length === 0) return;
  const names = creates.map((p) => String((p.decision.set as { name: string }).name).toLowerCase());
  const taken = await tx
    .select({ teamId: label.teamId, name: sql<string>`lower(${label.name})` })
    .from(label)
    .where(
      and(
        eq(label.workspaceId, env.workspaceId),
        isNull(label.archivedAt),
        inArray(sql`lower(${label.name})`, names),
      ),
    );
  const used = new Set(taken.map((t) => `${t.teamId ?? ''}|${t.name}`));
  for (const p of creates) {
    const set = p.decision.set as { name: string; teamId: string | null };
    const scope = set.teamId ?? '';
    if (!used.has(`${scope}|${set.name.toLowerCase()}`)) {
      used.add(`${scope}|${set.name.toLowerCase()}`);
      continue;
    }
    const base = set.name.slice(0, 70);
    let name = `${base} (Linear)`;
    for (let n = 2; used.has(`${scope}|${name.toLowerCase()}`); n++) name = `${base} (Linear ${n})`;
    used.add(`${scope}|${name.toLowerCase()}`);
    (p.decision.set as { name: string }).name = name;
    env.notes.push(
      noteOf('unknown_value', 'info', 'label', {
        teamExternalId: p.full.teamExternalId,
        identifier: name,
        data: { field: 'name', reason: 'name_taken' },
      }),
    );
  }
}

const HANDLERS: Partial<Record<ImportKind, Handler>> = {
  team: {
    table: team,
    // Visibility and members are decided when the team is published; until then it is private and empty.
    hooks: { teamIds: (m) => [m.id], leave: { fields: ['private'], sets: ['members'] } },
    createColumns: () => ({ private: true }),
    createBase: (p) => ({ ...p.decision.nextBase, [UNPUBLISHED]: '1' }),
    afterWrite: tightenTeams,
  },
  state: { table: workflowState, hooks: { teamIds: teamOfFields } },
  label: { table: label, hooks: { teamIds: teamOfFields }, prepare: freeLabelNames },
  cycle: { table: cycle, hooks: { teamIds: teamOfFields }, afterWrite: cycleDays },
  project: {
    table: project,
    hooks: { teamIds: (m) => m.sets.teams ?? [] },
    afterWrite: projectSets,
  },
  milestone: { table: projectMilestone, hooks: { teamIds: () => [] } },
  project_update: {
    table: projectUpdate,
    hooks: {
      teamIds: () => [],
      // A post deleted here stays deleted: nothing of it comes back, whatever the policy.
      untouchable: (here) => here.fields.deletedAt !== null,
    },
  },
  document: { table: document, hooks: { teamIds: teamOfFields } },
  template: { table: issueTemplate, hooks: { teamIds: teamOfFields } },
  // Written when the teams are published: they would be seen at once.
  initiative: { table: initiative, hooks: { teamIds: () => [] }, afterWrite: initiativeSets },
  view: { table: savedView, hooks: { teamIds: teamOfFields } },
};

/** The texts of the kinds that can hold a file, by field: what a later run may take a file out of. */
export const TEXT_FIELD: Partial<Record<ImportKind, string>> = {
  issue: 'description',
  comment: 'body',
  project: 'content',
  project_update: 'body',
  document: 'body',
  initiative: 'description',
};

/** What the write step writes: the rest waits for publishing. */
export const PUBLISH_KINDS: readonly ImportKind[] = ['initiative', 'view'];
export const CONTAINER_KINDS = (Object.keys(HANDLERS) as ImportKind[]).filter(
  (kind) => !PUBLISH_KINDS.includes(kind),
);

/** One batch of one kind: decide, write, keep the reference. Called inside the transaction of the batch. */
export async function writeContainerBatch(
  tx: Tx,
  env: Env,
  kind: ImportKind,
  items: readonly SourceItem[],
): Promise<void> {
  const handler = HANDLERS[kind];
  if (!handler) throw new Error(`no writer for ${kind}`);
  const { planned } = await decideBatch(tx, env, kind, items, handler.hooks);
  const creates = planned.filter((p) => p.decision.op === 'create');
  await handler.prepare?.(tx, env, creates);

  await insertRows(
    tx,
    handler.table,
    creates.map((p) => ({
      id: p.full.id,
      workspaceId: env.workspaceId,
      ...toColumns(kind, p.decision.set),
      ...handler.createColumns?.(p),
    })),
  );
  const table = handler.table as unknown as typeof team;
  for (const p of planned) {
    if (p.decision.op !== 'update') continue;
    const columns = toColumns(kind, p.decision.set);
    if (Object.keys(columns).length === 0) continue;
    await tx
      .update(table)
      .set(columns as never)
      .where(and(eq(table.workspaceId, env.workspaceId), eq(table.id, p.full.id)));
  }
  await handler.afterWrite?.(tx, env, planned);

  const base = (p: Planned) =>
    p.decision.op === 'create' && handler.createBase ? handler.createBase(p) : p.decision.nextBase;
  await writeRefs(tx, env, kind, refsOf(planned, base));
  await writeFileRows(tx, env, planned);
  const field = TEXT_FIELD[kind];
  if (field) env.afterCommit.push(...(await dropUnusedFiles(tx, env, kind, field, planned)));
  await writeNotes(tx, env, env.notes.splice(0));
}
