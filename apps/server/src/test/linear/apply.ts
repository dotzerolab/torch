// A small stand-in for the writer of a later step, for tests only: puts what the mapping produced into the tables, so a
// test can check that every row passes the database's own checks, and that a second plan of an unchanged world finds
// everything as it is. It is not the real writer: no hold, no events, no publishing.
import {
  comment as commentTable,
  cycle,
  cycleDay,
  document,
  embeddedFile,
  externalRef,
  initiative,
  initiativeProject,
  issue,
  issueActivity,
  issueLabel,
  issueLink,
  issueRelation,
  issueSubscriber,
  issueTemplate,
  label,
  member,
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
import type { Tx } from '../../db.ts';
import { mapIssueActivity } from '../../import/map/objects.ts';
import type { MapContext, Mapped, SourceItem } from '../../import/map/types.ts';
import { baseOf } from '../../import/merge.ts';

type Done = Extract<Mapped, { fields: unknown }>;
const when = (value: unknown): Date | null => (typeof value === 'string' ? new Date(value) : null);
const at = (value: unknown): Date => when(value) ?? new Date(0);
// biome-ignore lint/suspicious/noExplicitAny: the fields of a mapped row, whatever its kind
const S = (m: Done) => m.fields as Record<string, any>;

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
] as const;

/** The people the import makes (deactivated persons and the service members), as the writer would. */
export async function applyPeople(
  tx: Tx,
  workspaceId: string,
  ctx: MapContext,
  now: Date,
): Promise<void> {
  const plans = [...ctx.people.values(), ctx.linearAuthor].filter(
    (p) => p.how === 'new' || p.how === 'service',
  );
  if (plans.length === 0) return;
  await tx.insert(member).values(
    plans.map((p) => ({
      id: p.memberId,
      workspaceId,
      email: p.email,
      name: p.name,
      handle: p.handle,
      role: p.role,
      kind: p.how === 'service' ? ('service' as const) : ('person' as const),
      deactivatedAt: now,
    })),
  );
}

export async function applyMapped(
  tx: Tx,
  workspaceId: string,
  ctx: MapContext,
  list: readonly { mapped: Done; item: SourceItem }[],
  options: { refs?: boolean; fileHost?: string } = {},
): Promise<void> {
  const w = workspaceId;
  const byKind = (kind: string) => list.filter((e) => e.mapped.kind === kind);
  const files = new Map<string, Done['files'][number]>();
  for (const { mapped } of list) for (const f of mapped.files) files.set(f.id, f);

  for (const { mapped: m } of byKind('team')) {
    const f = S(m);
    await tx.insert(team).values({
      id: m.id,
      workspaceId: w,
      key: f.key,
      name: f.name,
      private: f.private,
      timezone: f.timezone,
      cyclesEnabled: f.cyclesEnabled,
      cycleWeeks: f.cycleWeeks,
      cycleStartWeekday: f.cycleStartWeekday,
      cycleStartMinute: f.cycleStartMinute,
      cycleUpcoming: f.cycleUpcoming,
      triageEnabled: f.triageEnabled,
      estimateScale: f.estimateScale,
      movingFrom: 'linear',
    });
    const members = m.sets.members ?? [];
    if (members.length > 0) {
      await tx
        .insert(teamMember)
        .values(members.map((memberId) => ({ workspaceId: w, teamId: m.id, memberId })));
    }
  }
  for (const { mapped: m } of byKind('state')) {
    const f = S(m);
    await tx.insert(workflowState).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      name: f.name,
      type: f.type,
      position: f.position,
      color: f.color,
      archivedAt: when(f.archivedAt),
    });
  }
  const labels = byKind('label');
  for (const { mapped: m } of labels) {
    const f = S(m);
    await tx.insert(label).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      parentId: null,
      name: f.name,
      color: f.color,
      isGroup: f.isGroup,
      archivedAt: when(f.archivedAt),
    });
  }
  for (const { mapped: m } of labels) {
    const f = S(m);
    if (f.parentId)
      await tx.update(label).set({ parentId: f.parentId }).where(eqId(label.id, m.id));
  }
  for (const { mapped: m } of byKind('cycle')) {
    const f = S(m);
    await tx.insert(cycle).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      number: f.number,
      name: f.name,
      startsAt: at(f.startsAt),
      endsAt: at(f.endsAt),
      timezone: f.timezone,
      startedAt: when(f.startedAt),
      completedAt: when(f.completedAt),
    });
    if (f.days.length > 0) {
      await tx.insert(cycleDay).values(
        f.days.map((d: Record<string, number | string>) => ({
          workspaceId: w,
          teamId: f.teamId,
          cycleId: m.id,
          day: d.day,
          scopeCount: d.scopeCount,
          scopePoints: d.scopePoints,
          completedCount: d.completedCount,
          completedPoints: d.completedPoints,
        })),
      );
    }
  }
  for (const { mapped: m } of byKind('project')) {
    const f = S(m);
    await tx.insert(project).values({
      id: m.id,
      workspaceId: w,
      name: f.name,
      icon: f.icon,
      summary: f.summary,
      content: f.content,
      leadId: f.leadId,
      status: f.status,
      startDate: f.startDate,
      targetDate: f.targetDate,
      health: f.health,
      healthAt: when(f.healthAt),
      createdBy: f.createdBy,
      createdAt: at(f.createdAt),
      updatedAt: at(f.updatedAt),
      archivedAt: when(f.archivedAt),
    });
    await tx
      .insert(projectTeam)
      .values((m.sets.teams ?? []).map((teamId) => ({ workspaceId: w, projectId: m.id, teamId })));
    if ((m.sets.members ?? []).length > 0) {
      await tx
        .insert(projectMember)
        .values(
          (m.sets.members ?? []).map((memberId) => ({ workspaceId: w, projectId: m.id, memberId })),
        );
    }
  }
  for (const { mapped: m } of byKind('milestone')) {
    const f = S(m);
    await tx.insert(projectMilestone).values({
      id: m.id,
      workspaceId: w,
      projectId: f.projectId,
      name: f.name,
      description: f.description,
      targetDate: f.targetDate,
      sortOrder: f.sortOrder,
      createdAt: at(f.createdAt),
      updatedAt: at(f.updatedAt),
    });
  }
  for (const { mapped: m } of byKind('project_update')) {
    const f = S(m);
    await tx.insert(projectUpdate).values({
      id: m.id,
      workspaceId: w,
      projectId: f.projectId,
      authorId: f.authorId,
      health: f.health,
      body: f.body,
      createdAt: at(f.createdAt),
      editedAt: when(f.editedAt),
    });
  }
  for (const { mapped: m } of byKind('initiative')) {
    const f = S(m);
    await tx.insert(initiative).values({
      id: m.id,
      workspaceId: w,
      name: f.name,
      description: f.description,
      ownerId: f.ownerId,
      targetDate: f.targetDate,
      createdAt: at(f.createdAt),
      updatedAt: at(f.updatedAt),
      archivedAt: when(f.archivedAt),
    });
    if ((m.sets.projects ?? []).length > 0) {
      await tx.insert(initiativeProject).values(
        (m.sets.projects ?? []).map((projectId) => ({
          workspaceId: w,
          initiativeId: m.id,
          projectId,
        })),
      );
    }
  }
  for (const { mapped: m } of byKind('document')) {
    const f = S(m);
    await tx.insert(document).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      title: f.title,
      body: f.body,
      createdBy: f.createdBy,
      updatedBy: f.updatedBy,
      createdAt: at(f.createdAt),
      updatedAt: at(f.updatedAt),
      archivedAt: when(f.archivedAt),
      projectId: f.projectId,
    });
  }
  const issues = byKind('issue');
  for (const { mapped: m } of issues) {
    const f = S(m);
    await tx.insert(issue).values({
      id: m.id,
      workspaceId: w,
      teamId: f.place.teamId,
      number: f.place.number,
      title: f.title,
      description: f.description,
      stateId: f.state.stateId,
      priority: f.priority,
      estimate: f.estimate,
      dueDate: f.dueDate,
      assigneeId: f.assigneeId,
      creatorId: f.creatorId,
      parentId: null,
      sortOrder: f.sortOrder,
      createdAt: at(f.createdAt),
      updatedAt: at(f.updatedAt),
      startedAt: when(f.state.startedAt),
      completedAt: when(f.state.completedAt),
      canceledAt: when(f.state.canceledAt),
      archivedAt: when(f.archivedAt),
      cycleId: f.cycleId,
      projectId: f.project.projectId,
      projectMilestoneId: f.project.milestoneId,
    });
  }
  for (const { mapped: m } of issues) {
    const f = S(m);
    if (f.parentId)
      await tx.update(issue).set({ parentId: f.parentId }).where(eqId(issue.id, m.id));
    if ((m.sets.labels ?? []).length > 0) {
      await tx.insert(issueLabel).values(
        (m.sets.labels ?? []).map((labelId) => ({
          workspaceId: w,
          teamId: f.place.teamId,
          issueId: m.id,
          labelId,
        })),
      );
    }
    if ((m.sets.subscribers ?? []).length > 0) {
      await tx.insert(issueSubscriber).values(
        (m.sets.subscribers ?? []).map((memberId) => ({
          workspaceId: w,
          teamId: f.place.teamId,
          issueId: m.id,
          memberId,
        })),
      );
    }
  }
  for (const { item } of list.filter((e) => e.mapped.kind === 'issue')) {
    const row = mapIssueActivity(item, ctx);
    if (row)
      await tx.insert(issueActivity).values({
        workspaceId: w,
        teamId: row.teamId,
        issueId: row.issueId,
        actorId: null,
        client: 'import',
        type: row.type,
        fromValue: null,
        toValue: row.toValue,
        createdAt: new Date(row.createdAt),
      });
  }
  for (const { mapped: m } of byKind('relation')) {
    const f = S(m);
    await tx.insert(issueRelation).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      issueId: f.issueId,
      relatedTeamId: f.relatedTeamId,
      relatedIssueId: f.relatedIssueId,
      type: f.type,
      createdBy: f.createdBy,
      createdAt: at(f.createdAt),
    });
  }
  const comments = byKind('comment');
  for (const { mapped: m } of comments) {
    const f = S(m);
    await tx.insert(commentTable).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      issueId: f.issueId,
      parentId: null,
      authorId: f.authorId,
      body: f.body,
      reactions: f.reactions,
      createdAt: at(f.createdAt),
      editedAt: when(f.editedAt),
      resolvedAt: when(f.resolvedAt),
      resolvedBy: f.resolvedBy,
    });
  }
  for (const { mapped: m } of comments) {
    const f = S(m);
    if (f.parentId)
      await tx
        .update(commentTable)
        .set({ parentId: f.parentId })
        .where(eqId(commentTable.id, m.id));
  }
  for (const { mapped: m } of byKind('link')) {
    const f = S(m);
    await tx.insert(issueLink).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      issueId: f.issueId,
      url: f.url,
      title: f.title,
      createdBy: f.createdBy,
      createdAt: at(f.createdAt),
    });
  }
  for (const { mapped: m } of byKind('view')) {
    const f = S(m);
    await tx.insert(savedView).values({
      id: m.id,
      workspaceId: w,
      teamId: f.teamId,
      ownerId: f.ownerId,
      name: f.name,
      filters: f.filters,
      display: f.display,
      shared: f.shared,
      createdAt: at(f.createdAt),
      updatedAt: at(f.updatedAt),
    });
  }
  for (const { mapped: m } of byKind('template')) {
    const f = S(m);
    await tx
      .insert(issueTemplate)
      .values({ id: m.id, workspaceId: w, teamId: f.teamId, name: f.name, fields: f.fields });
  }
  for (const f of files.values()) {
    const sourceKey =
      options.fileHost && f.sourceKey.includes(options.fileHost)
        ? f.sourceKey.replace(/^https?:\/\/[^/]+/, 'https://uploads.linear.app')
        : f.sourceKey;
    await tx
      .insert(embeddedFile)
      .values({ id: f.id, workspaceId: w, ownerType: f.ownerType, ownerId: f.ownerId, sourceKey });
  }
  if (options.refs) {
    for (const { mapped: m } of list) {
      await tx.insert(externalRef).values({
        workspaceId: w,
        subjectType: m.kind,
        subjectId: m.id,
        source: 'linear',
        externalId: m.externalId,
        url: m.url,
        base: baseOf(m),
      });
    }
  }
}

import { eq } from 'drizzle-orm';

const eqId = (column: Parameters<typeof eq>[0], value: string) => eq(column, value);

export { ORDER };
