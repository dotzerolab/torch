// The registry: every operation of /api/v1, once. Hono routes (`mountOperations`) and the OpenAPI document
// (`buildOpenApi`) are both made from this list, so a route that is not here does not exist and a route that is here
// is in the document. `registry.test.ts` compares it with the routes the app registers; `V1_ENDPOINTS` (endpoints.ts)
// holds the permission row of each, and `coverage.test.ts` fails when one is missing.
import { member, serviceToken, team } from '@torch/shared/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { v1Error } from './envelope.ts';
import { honoPath, type Operation, respond } from './operation.ts';
import { meSchema } from './schemas.ts';

export { honoPath, type Operation };

/** Who the token is: the account, the teams it is listed in and the token itself. Never the hash. */
const getMe: Operation = {
  id: 'getMe',
  method: 'get',
  path: '/me',
  summary: 'Who the token is: its account, its teams and its rate limit',
  success: { status: 200, body: meSchema },
  errors: [],
  handler: async ({ orm, caller }) => {
    const { actor, accountId, tokenId, rateLimitPerMinute } = caller;
    const teamIds = [...actor.teamIds];
    const [[account], teams, [token]] = await Promise.all([
      orm
        .select({ id: member.id, name: member.name, handle: member.handle })
        .from(member)
        .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, accountId))),
      teamIds.length === 0
        ? Promise.resolve([])
        : orm
            .select({ id: team.id, key: team.key, name: team.name, private: team.private })
            .from(team)
            .where(and(eq(team.workspaceId, actor.workspaceId), inArray(team.id, teamIds)))
            .orderBy(asc(team.key)),
      orm
        .select({ id: serviceToken.id, name: serviceToken.name })
        .from(serviceToken)
        .where(eq(serviceToken.id, tokenId)),
    ]);
    if (!account || !token) return v1Error('unauthenticated', 401);
    return respond(200, {
      account,
      workspaceId: actor.workspaceId,
      teams,
      token: { id: token.id, name: token.name, rateLimitPerMinute },
    });
  },
};

export const V1_OPERATIONS: readonly Operation[] = [getMe];
