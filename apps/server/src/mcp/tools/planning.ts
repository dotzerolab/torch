// Projects, project updates and cycles. A project is read through the teams the person sees: only those are named, and
// every number counts the issues of those teams only (the services do that; nothing here adds a read of its own that
// could say more). Projects are read only through `projects/visible.ts` and its services.
import {
  CYCLE_ISSUES_MAX,
  cycleGet,
  cycleList,
  decodeStampCursor,
  encodeCursor,
  listShare,
  listText,
  projectGet,
  projectList,
  type projectUpdateOut,
  projectUpdatePost,
} from '@torch/mcp';
import { issue } from '@torch/shared/db/schema';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { cycleProgress } from '../../cycles/progress.ts';
import { type CycleState, getCycle, listCycles } from '../../cycles/service.ts';
import type { ProjectDto, ProjectUpdateDto } from '../../projects/dto.ts';
import { listMilestones } from '../../projects/milestones.ts';
import { getProject, listProjects } from '../../projects/service.ts';
import { latestUpdates, listUpdates, postUpdate } from '../../projects/updates.ts';
import {
  decodeCursor as decodeProjectCursor,
  encodeCursor as encodeProjectCursor,
} from '../../projects/visible.ts';
import { listVisibleTeams } from '../../teams/visible.ts';
import { type BoundTool, bindTool, type ToolContext } from '../context.ts';
import { resolveTeamRef } from '../refs.ts';
import { failed, invalidCursor, notFound } from './failure.ts';
import { describeIssues, namedPeople } from './issue-read.ts';

/** The updates shown with a project: the latest five. */
const UPDATES_IN_PROJECT = 5;

type Person = { id: string; name: string | null };
type UpdateOut = z.infer<typeof projectUpdateOut>;

async function teamKeys(ctx: ToolContext): Promise<Map<string, string>> {
  const teams = await listVisibleTeams(ctx.orm, ctx.actor);
  return new Map(teams.ok ? teams.value.map((entry) => [entry.id, entry.key]) : []);
}

const projectUrl = (ctx: ToolContext, id: string) => `${ctx.appUrl}/projects/${id}`;
const cycleUrl = (ctx: ToolContext, key: string, number: number) =>
  `${ctx.appUrl}/teams/${encodeURIComponent(key)}/cycles/${number}`;

function updateOut(dto: ProjectUpdateDto, people: Map<string, Person>): UpdateOut {
  return {
    id: dto.id,
    health: dto.health,
    body: dto.body,
    author: dto.authorId ? (people.get(dto.authorId) ?? { id: dto.authorId, name: null }) : null,
    createdAt: dto.createdAt,
    editedAt: dto.editedAt,
    deleted: dto.deletedAt !== null,
  };
}

/** An update as an item of a list shows it. */
const cutUpdate = (update: UpdateOut, share: number): UpdateOut => ({
  ...update,
  body: listText(update.body, share, 'project_get'),
});

/** What a list and a get show of a project; `teams` are the teams the person sees, in key order. */
function compactOf(
  ctx: ToolContext,
  dto: ProjectDto,
  parts: { keys: Map<string, string>; people: Map<string, Person> },
) {
  return {
    id: dto.id,
    name: dto.name,
    status: dto.status,
    health: dto.health,
    lead: dto.leadId ? (parts.people.get(dto.leadId) ?? { id: dto.leadId, name: null }) : null,
    targetDate: dto.targetDate,
    teams: dto.teamIds
      .flatMap((id) => {
        const key = parts.keys.get(id);
        return key === undefined ? [] : [{ key }];
      })
      .sort((a, b) => a.key.localeCompare(b.key)),
    url: projectUrl(ctx, dto.id),
  };
}

/** A tool's cursor (`{ u, i }`) as the service writes its own, or null when the text is not one of ours. */
function serviceCursor(text: string | undefined): string | undefined | null {
  if (text === undefined) return undefined;
  const at = decodeStampCursor(text);
  return at ? encodeProjectCursor(at.stamp, at.id) : null;
}

const STATE_OF_SCOPE: Record<string, CycleState | undefined> = {
  current: 'active',
  upcoming: 'upcoming',
  past: 'completed',
  all: undefined,
};

export const planningTools: readonly BoundTool[] = [
  bindTool(projectList, async (ctx, input) => {
    let teamId: string | undefined;
    if (input.team !== undefined) {
      const found = await resolveTeamRef(ctx.orm, ctx.actor, input.team);
      if (!found) return notFound();
      teamId = found;
    }
    const cursor = serviceCursor(input.cursor);
    if (cursor === null) return invalidCursor();
    const page = await listProjects(ctx.orm, ctx.actor, {
      limit: input.limit,
      ...(teamId === undefined ? {} : { teamId }),
      ...(input.status === undefined ? {} : { statuses: input.status }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!page.ok) return failed(page);
    const projects = page.value.projects;
    const keys = await teamKeys(ctx);
    const latest =
      input.detail === true
        ? await latestUpdates(
            ctx.orm,
            ctx.actor,
            projects.map((p) => p.id),
          )
        : null;
    const people = await namedPeople(ctx, [
      ...projects.map((entry) => entry.leadId),
      ...[...(latest?.values() ?? [])].map((entry) => entry.authorId),
    ]);
    const next = page.value.nextCursor ? decodeProjectCursor(page.value.nextCursor) : null;
    // With detail each project holds two texts, its summary and its latest update: all share one total.
    const share = listShare(
      latest === null
        ? []
        : [...projects.map((dto) => dto.summary), ...[...latest.values()].map((u) => u.body)],
    );
    return {
      ok: true,
      data: {
        items: projects.map((dto) => ({
          ...compactOf(ctx, dto, { keys, people }),
          ...(latest === null
            ? {}
            : {
                summary: listText(dto.summary, share, 'project_get'),
                latestUpdate: latest.has(dto.id)
                  ? cutUpdate(updateOut(latest.get(dto.id) as ProjectUpdateDto, people), share)
                  : null,
              }),
        })),
        nextCursor: next ? encodeCursor({ u: next.stamp, i: next.id }) : null,
      },
    };
  }),

  bindTool(projectGet, async (ctx, input) => {
    const found = await getProject(ctx.orm, ctx.actor, input.project.trim().toLowerCase());
    if (!found.ok) return failed(found);
    const dto = found.value;
    const milestones = await listMilestones(ctx.orm, ctx.actor, dto.id);
    if (!milestones.ok) return failed(milestones);
    const updates = await listUpdates(ctx.orm, ctx.actor, dto.id, { limit: UPDATES_IN_PROJECT });
    if (!updates.ok) return failed(updates);
    const keys = await teamKeys(ctx);
    const people = await namedPeople(ctx, [
      dto.leadId,
      ...dto.memberIds,
      ...updates.value.updates.map((entry) => entry.authorId),
    ]);
    return {
      ok: true,
      data: {
        ...compactOf(ctx, dto, { keys, people }),
        summary: dto.summary,
        content: dto.content ?? '',
        startDate: dto.startDate,
        members: dto.memberIds.map((id) => people.get(id) ?? { id, name: null }),
        progress: dto.progress,
        canEdit: dto.canEdit,
        milestones: milestones.value.map((entry) => ({
          id: entry.id,
          name: entry.name,
          description: entry.description,
          targetDate: entry.targetDate,
          issues: entry.issues,
          done: entry.done,
        })),
        updates: updates.value.updates.map((entry) => updateOut(entry, people)),
      },
    };
  }),

  bindTool(projectUpdatePost, async (ctx, input) => {
    const posted = await postUpdate(
      ctx.orm,
      ctx.actor,
      input.project.trim().toLowerCase(),
      { health: input.health, body: input.body },
      input.idempotency_key === undefined ? {} : { idempotencyKey: input.idempotency_key },
    );
    if (!posted.ok) return failed(posted);
    const people = await namedPeople(ctx, [posted.value.authorId]);
    return {
      ok: true,
      data: {
        project: { id: posted.value.projectId },
        update: updateOut(posted.value, people),
      },
    };
  }),

  bindTool(cycleList, async (ctx, input) => {
    const teamId = await resolveTeamRef(ctx.orm, ctx.actor, input.team);
    if (!teamId) return notFound();
    const found = await listCycles(
      ctx.orm,
      ctx.actor,
      teamId,
      STATE_OF_SCOPE[input.scope ?? 'current'],
    );
    if (!found.ok) return failed(found);
    const key = (await teamKeys(ctx)).get(teamId) ?? '';
    const progress = await cycleProgress(ctx.orm, found.value);
    return {
      ok: true,
      data: {
        items: found.value.map((entry) => ({
          id: entry.id,
          number: entry.number,
          name: entry.name,
          state: entry.state,
          startsAt: entry.startsAt,
          endsAt: entry.endsAt,
          progress: progress.get(entry.id) ?? { total: 0, done: 0 },
          url: cycleUrl(ctx, key, entry.number),
        })),
      },
    };
  }),

  bindTool(cycleGet, async (ctx, input) => {
    const found = await getCycle(ctx.orm, ctx.actor, input.cycle.trim().toLowerCase(), {
      now: ctx.now(),
    });
    if (!found.ok) return failed(found);
    const { cycle: row, stats } = found.value;
    // One read, bounded: the issues of the cycle's team that are in it and not archived, one more than is shown so that
    // "more than 250" is known without counting them.
    const rows = await ctx.orm
      .select()
      .from(issue)
      .where(
        and(
          eq(issue.workspaceId, ctx.actor.workspaceId),
          eq(issue.teamId, row.teamId),
          eq(issue.cycleId, row.id),
          isNull(issue.archivedAt),
        ),
      )
      .orderBy(desc(issue.updatedAt), desc(issue.id))
      .limit(CYCLE_ISSUES_MAX + 1);
    const shown = rows.slice(0, CYCLE_ISSUES_MAX);
    const key = (await teamKeys(ctx)).get(row.teamId) ?? '';
    const progress = (await cycleProgress(ctx.orm, [row])).get(row.id) ?? { total: 0, done: 0 };
    return {
      ok: true,
      data: {
        id: row.id,
        number: row.number,
        name: row.name,
        state: row.state,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        progress,
        url: cycleUrl(ctx, key, row.number),
        team: { key },
        stats: {
          unit: stats.unit,
          scopeAtStart: stats.summary.scopeAtStart,
          added: stats.summary.added,
          removed: stats.summary.removed,
          completed: stats.summary.completed,
          remaining: stats.summary.remaining,
          rolledOverIn: stats.summary.rolledOverIn,
          rolledOverOut: stats.summary.rolledOverOut,
          byState: stats.byState,
        },
        issues: await describeIssues(ctx, shown, input.detail === true),
        truncated: rows.length > CYCLE_ISSUES_MAX,
      },
    };
  }),
];
