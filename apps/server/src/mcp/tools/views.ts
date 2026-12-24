import { labelList, viewList, viewRun } from '@torch/mcp';
import { scanIssues } from '../../issues/scan.ts';
import { listLabels } from '../../labels/service.ts';
import { listVisibleTeams } from '../../teams/visible.ts';
import { listViews } from '../../views/service.ts';
import { type BoundTool, bindTool, type ToolContext } from '../context.ts';
import { resolveTeamRef } from '../refs.ts';
import { failed, notFound } from './failure.ts';
import { describeIssues } from './issue-read.ts';
import { dayOf } from './issues.ts';

async function teamKeys(ctx: ToolContext): Promise<Map<string, string>> {
  const teams = await listVisibleTeams(ctx.orm, ctx.actor);
  return new Map(teams.ok ? teams.value.map((entry) => [entry.id, entry.key]) : []);
}

export const viewTools: readonly BoundTool[] = [
  bindTool(labelList, async (ctx, input) => {
    let teamId: string | undefined;
    if (input.team !== undefined) {
      const found = await resolveTeamRef(ctx.orm, ctx.actor, input.team);
      if (!found) return notFound();
      teamId = found;
    }
    const labels = await listLabels(ctx.orm, ctx.actor, teamId === undefined ? {} : { teamId });
    if (!labels.ok) return failed(labels);
    const keys = await teamKeys(ctx);
    return {
      ok: true,
      data: {
        items: labels.value.map((entry) => ({
          id: entry.id,
          name: entry.name,
          color: entry.color,
          team:
            entry.teamId && keys.has(entry.teamId)
              ? { key: keys.get(entry.teamId) as string }
              : null,
        })),
      },
    };
  }),

  bindTool(viewList, async (ctx, input) => {
    let teamId: string | undefined;
    if (input.team !== undefined) {
      const found = await resolveTeamRef(ctx.orm, ctx.actor, input.team);
      if (!found) return notFound();
      teamId = found;
    }
    const views = await listViews(ctx.orm, ctx.actor, teamId === undefined ? {} : { teamId });
    if (!views.ok) return failed(views);
    const keys = await teamKeys(ctx);
    return {
      ok: true,
      data: {
        items: views.value.map((entry) => ({
          id: entry.id,
          name: entry.name,
          team: keys.has(entry.teamId) ? { key: keys.get(entry.teamId) as string } : null,
          shared: entry.shared,
        })),
      },
    };
  }),

  bindTool(viewRun, async (ctx, input) => {
    // The views the person may open (their own and the shared ones of the teams they see): the one asked for is among
    // them or it is not there, whatever the reason.
    const views = await listViews(ctx.orm, ctx.actor);
    if (!views.ok) return failed(views);
    const wanted = input.view.trim().toLowerCase();
    const found = views.value.find((entry) => entry.id === wanted);
    if (!found) return notFound();
    const page = await scanIssues(ctx.orm, ctx.actor, {
      filter: found.filters,
      teamId: found.teamId,
      includeArchived: found.display.showArchived,
      today: dayOf(ctx, input.today),
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (!page.ok) return failed(page);
    return {
      ok: true,
      data: {
        items: await describeIssues(ctx, page.value.items, input.detail === true),
        nextCursor: page.value.nextCursor,
      },
    };
  }),
];
