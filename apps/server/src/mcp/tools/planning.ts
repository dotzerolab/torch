// Projects and project updates. A project is read through the teams the person sees: only those are named, and
// every number counts the issues of those teams only (the services do that; nothing here adds a read of its own that
// could say more). Projects are read only through `projects/visible.ts` and its services.
import {
  decodeStampCursor,
  encodeCursor,
  projectGet,
  projectList,
  type projectUpdateOut,
  projectUpdatePost,
} from '@torch/mcp';
import type { z } from 'zod';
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
import { namedPeople } from './issue-read.ts';

/** The updates shown with a project: the latest five. */
const UPDATES_IN_PROJECT = 5;

type Person = { id: string; name: string | null };
type UpdateOut = z.infer<typeof projectUpdateOut>;

async function teamKeys(ctx: ToolContext): Promise<Map<string, string>> {
  const teams = await listVisibleTeams(ctx.orm, ctx.actor);
  return new Map(teams.ok ? teams.value.map((entry) => [entry.id, entry.key]) : []);
}

const projectUrl = (ctx: ToolContext, id: string) => `${ctx.appUrl}/projects/${id}`;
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
    return {
      ok: true,
      data: {
        items: projects.map((dto) => ({
          ...compactOf(ctx, dto, { keys, people }),
          ...(latest === null
            ? {}
            : {
                summary: dto.summary,
                latestUpdate: latest.has(dto.id)
                  ? updateOut(latest.get(dto.id) as ProjectUpdateDto, people)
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
];
