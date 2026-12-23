import { me } from '@torch/mcp';
import { member, workspace } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { listVisibleTeams } from '../../teams/visible.ts';
import { bindTool } from '../context.ts';

/** The caller's own data and nothing else: no other member, no token field, no secret. */
export const meTools = [
  bindTool(me, async (ctx) => {
    const [row] = await ctx.orm
      .select({
        id: member.id,
        name: member.name,
        email: member.email,
        role: member.role,
        workspaceName: workspace.name,
      })
      .from(member)
      .innerJoin(workspace, eq(workspace.id, member.workspaceId))
      .where(and(eq(member.workspaceId, ctx.actor.workspaceId), eq(member.id, ctx.actor.memberId)))
      .limit(1);
    const teams = await listVisibleTeams(ctx.orm, ctx.actor);
    if (!row || !teams.ok) {
      return { ok: false, error: 'not_found', message: 'The person is not available.' };
    }
    return {
      ok: true,
      data: {
        member: { id: row.id, name: row.name, email: row.email, role: row.role },
        workspace: { id: ctx.actor.workspaceId, name: row.workspaceName },
        teams: teams.value.map(({ id, key, name }) => ({ id, key, name })),
        scopes: ctx.caller.scopes,
        client: ctx.caller.clientName,
      },
    };
  }),
];
