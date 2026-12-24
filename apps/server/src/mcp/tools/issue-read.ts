// The one way a tool shows an issue: the compact form for lists, the full form for `issue_get` and for every tool that
// changes an issue (a write answers with what a read would, never with the row the write touched). Everything is read
// through the services and the visibility rules of the app: an issue through `getIssue`, relations through
// `listRelations`, comments through `listComments`; names of people only for people the caller can see, projects only
// when one of their teams is visible.

import type { compactIssue, fullIssue } from '@torch/mcp';
import {
  cycle,
  type IssueRow,
  issue,
  issueLabel,
  issueLink,
  label,
  member,
  project,
  projectMilestone,
  projectTeam,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import { canSeeMember } from '@torch/shared/permissions';
import { and, eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import type { CommentDto } from '../../comments/dto.ts';
import { listComments } from '../../comments/service.ts';
import { getIssue } from '../../issues/get-issue.ts';
import { listRelations } from '../../issues/relations.ts';
import { listVisibleTeams } from '../../teams/visible.ts';
import type { ToolContext, ToolOutcome } from '../context.ts';
import { failed } from './failure.ts';

export type Compact = z.infer<typeof compactIssue>;
export type Full = z.infer<typeof fullIssue>;
type Person = { id: string; name: string | null };

/** The first page of comments an `issue_get` shows. */
export const COMMENTS_IN_ISSUE = 20;

export const issueUrl = (ctx: ToolContext, ref: string): string => `${ctx.appUrl}/issues/${ref}`;

/**
 * The people behind these ids, with a name only for those the caller may see (a guest sees themselves and the people of
 * their teams). The id is always given back; a name that may not be shown is null.
 */
export async function namedPeople(
  ctx: ToolContext,
  ids: readonly (string | null)[],
): Promise<Map<string, Person>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  const people = new Map<string, Person>(wanted.map((id) => [id, { id, name: null }]));
  if (wanted.length === 0) return people;
  const rows = await ctx.orm
    .select({ id: member.id, name: member.name })
    .from(member)
    .where(and(eq(member.workspaceId, ctx.actor.workspaceId), inArray(member.id, wanted)));
  const memberships = await ctx.orm
    .select({ memberId: teamMember.memberId, teamId: teamMember.teamId })
    .from(teamMember)
    .where(
      and(
        eq(teamMember.workspaceId, ctx.actor.workspaceId),
        inArray(
          teamMember.memberId,
          rows.map((row) => row.id),
        ),
      ),
    );
  for (const row of rows) {
    const teamIds = new Set(
      memberships.filter((entry) => entry.memberId === row.id).map((entry) => entry.teamId),
    );
    const visible = canSeeMember(ctx.actor, {
      id: row.id,
      workspaceId: ctx.actor.workspaceId,
      teamIds,
    });
    people.set(row.id, { id: row.id, name: visible ? row.name : null });
  }
  return people;
}

async function visibleTeamKeys(ctx: ToolContext): Promise<Map<string, string> | null> {
  const teams = await listVisibleTeams(ctx.orm, ctx.actor);
  return teams.ok ? new Map(teams.value.map((entry) => [entry.id, entry.key])) : null;
}

/** Projects by id, named only when one of their teams is visible to the caller. */
async function visibleProjects(
  ctx: ToolContext,
  ids: readonly string[],
  teamIds: readonly string[],
): Promise<Map<string, { id: string; name: string }>> {
  if (ids.length === 0 || teamIds.length === 0) return new Map();
  const rows = await ctx.orm
    .selectDistinct({ id: project.id, name: project.name })
    .from(project)
    .innerJoin(
      projectTeam,
      and(eq(projectTeam.workspaceId, project.workspaceId), eq(projectTeam.projectId, project.id)),
    )
    .where(
      and(
        eq(project.workspaceId, ctx.actor.workspaceId),
        inArray(project.id, [...ids]),
        inArray(projectTeam.teamId, [...teamIds]),
      ),
    );
  return new Map(rows.map((row) => [row.id, row]));
}

const compactOf = (
  ctx: ToolContext,
  row: IssueRow,
  key: string,
  parts: {
    state: { name: string; type: string } | undefined;
    people: Map<string, Person>;
  },
): Compact => {
  const ref = `${key}-${row.number}`;
  return {
    ref,
    id: row.id,
    title: row.title,
    state: parts.state?.name ?? '',
    stateType: parts.state?.type ?? '',
    priority: row.priority,
    assignee: row.assigneeId ? (parts.people.get(row.assigneeId) ?? null) : null,
    team: { key },
    updatedAt: row.updatedAt.toISOString(),
    url: issueUrl(ctx, ref),
  };
};

/** Issues of teams the caller can see, as list items. `detail` adds description, labels, project, cycle, due date. */
export async function describeIssues(
  ctx: ToolContext,
  rows: readonly IssueRow[],
  detail: boolean,
): Promise<Compact[]> {
  if (rows.length === 0) return [];
  const keys = (await visibleTeamKeys(ctx)) ?? new Map<string, string>();
  const states = await ctx.orm
    .select({ id: workflowState.id, name: workflowState.name, type: workflowState.type })
    .from(workflowState)
    .where(
      and(
        eq(workflowState.workspaceId, ctx.actor.workspaceId),
        inArray(workflowState.id, [...new Set(rows.map((row) => row.stateId))]),
      ),
    );
  const stateById = new Map(states.map((state) => [state.id, state]));
  const people = await namedPeople(
    ctx,
    rows.map((row) => row.assigneeId),
  );
  const items = rows.map((row) =>
    compactOf(ctx, row, keys.get(row.teamId) ?? '', { state: stateById.get(row.stateId), people }),
  );
  if (!detail) return items;

  const ids = rows.map((row) => row.id);
  // The labels of these issues, by name: one read for the page.
  const labelRows = await ctx.orm
    .select({ issueId: issueLabel.issueId, id: label.id, name: label.name })
    .from(issueLabel)
    .innerJoin(label, eq(label.id, issueLabel.labelId))
    .where(and(eq(issueLabel.workspaceId, ctx.actor.workspaceId), inArray(issueLabel.issueId, ids)))
    .orderBy(label.name, label.id);
  const labelsOf = new Map<string, { id: string; name: string }[]>();
  for (const entry of labelRows) {
    labelsOf.set(entry.issueId, [
      ...(labelsOf.get(entry.issueId) ?? []),
      { id: entry.id, name: entry.name },
    ]);
  }
  const projectIds = [
    ...new Set(rows.map((row) => row.projectId).filter((id): id is string => id !== null)),
  ];
  const projects = await visibleProjects(ctx, projectIds, [...keys.keys()]);
  const cycleIds = [
    ...new Set(rows.map((row) => row.cycleId).filter((id): id is string => id !== null)),
  ];
  const cycles = cycleIds.length
    ? new Map(
        (
          await ctx.orm
            .select({ id: cycle.id, number: cycle.number, name: cycle.name })
            .from(cycle)
            .where(and(eq(cycle.workspaceId, ctx.actor.workspaceId), inArray(cycle.id, cycleIds)))
        ).map((entry) => [entry.id, entry]),
      )
    : new Map<string, { id: string; number: number; name: string | null }>();
  return items.map((item, index) => {
    const row = rows[index] as IssueRow;
    return {
      ...item,
      description: row.description,
      labels: labelsOf.get(row.id) ?? [],
      project: row.projectId ? (projects.get(row.projectId) ?? null) : null,
      cycle: row.cycleId ? (cycles.get(row.cycleId) ?? null) : null,
      dueDate: row.dueDate,
    };
  });
}

/** A comment as a tool shows it (counts of reactions, not who reacted). */
export function commentOut(
  dto: CommentDto,
  people: Map<string, Person>,
): z.infer<typeof fullIssue>['comments'][number] {
  return {
    id: dto.id,
    parentId: dto.parentId,
    author: people.get(dto.authorId) ?? { id: dto.authorId, name: null },
    body: dto.body,
    createdAt: dto.createdAt,
    editedAt: dto.editedAt,
    resolvedAt: dto.resolvedAt,
    deleted: dto.deleted,
    reactions: Object.fromEntries(
      Object.entries(dto.reactions).map(([emoji, who]) => [emoji, who.length]),
    ),
  };
}

/**
 * The full answer for one issue, by reference or id, through the same reads as the app. `commentsCursor` continues the
 * comment list (oldest first, 20 at a time).
 */
export async function readIssue(
  ctx: ToolContext,
  ref: string,
  commentsCursor?: string,
): Promise<ToolOutcome> {
  const found = await getIssue(ctx.orm, ctx.actor, ref);
  if (!found.ok) return failed(found);
  const dto = found.value;
  const [row] = await ctx.orm
    .select()
    .from(issue)
    .where(and(eq(issue.workspaceId, ctx.actor.workspaceId), eq(issue.id, dto.id)));
  if (!row) return failed({ code: 'not_found' });

  const comments = await listComments(ctx.orm, ctx.actor, dto.id, {
    limit: COMMENTS_IN_ISSUE,
    ...(commentsCursor === undefined ? {} : { cursor: commentsCursor }),
  });
  if (!comments.ok) return failed(comments);
  const relations = await listRelations(ctx.orm, ctx.actor, dto.id);
  if (!relations.ok) return failed(relations);
  const links = await ctx.orm
    .select({ id: issueLink.id, url: issueLink.url, title: issueLink.title })
    .from(issueLink)
    .where(and(eq(issueLink.workspaceId, ctx.actor.workspaceId), eq(issueLink.issueId, dto.id)))
    .orderBy(issueLink.createdAt, issueLink.id);

  const keys = (await visibleTeamKeys(ctx)) ?? new Map<string, string>();
  const [base] = await describeIssues(ctx, [row], true);
  if (!base) return failed({ code: 'not_found' });
  const people = await namedPeople(ctx, [
    row.creatorId,
    ...comments.value.comments.map((entry) => entry.authorId),
  ]);

  let parent: { ref: string } | null = null;
  if (row.parentId) {
    const [parentRow] = await ctx.orm
      .select({ teamId: issue.teamId, number: issue.number })
      .from(issue)
      .where(and(eq(issue.workspaceId, ctx.actor.workspaceId), eq(issue.id, row.parentId)));
    const key = parentRow ? keys.get(parentRow.teamId) : undefined;
    if (parentRow && key) parent = { ref: `${key}-${parentRow.number}` };
  }
  let milestone: { id: string; name: string } | null = null;
  if (row.projectMilestoneId && base.project) {
    const [found] = await ctx.orm
      .select({ id: projectMilestone.id, name: projectMilestone.name })
      .from(projectMilestone)
      .where(
        and(
          eq(projectMilestone.workspaceId, ctx.actor.workspaceId),
          eq(projectMilestone.id, row.projectMilestoneId),
        ),
      );
    milestone = found ?? null;
  }

  const full: Full = {
    ...base,
    description: row.description,
    labels: base.labels ?? [],
    project: base.project ?? null,
    cycle: base.cycle ?? null,
    milestone,
    dueDate: row.dueDate,
    estimate: row.estimate,
    creator: people.get(row.creatorId) ?? { id: row.creatorId, name: null },
    parent,
    createdAt: row.createdAt.toISOString(),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    relations: relations.relations.map((entry) => ({
      id: entry.id,
      type: entry.type,
      issue: entry.issue ? { ref: entry.issue.identifier, title: entry.issue.title } : null,
    })),
    links,
    externalRefs: dto.externalRefs,
    comments: comments.value.comments.map((entry) => commentOut(entry, people)),
    commentsCursor: comments.value.nextCursor,
  };
  return { ok: true, data: full };
}
