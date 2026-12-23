// A person's connections (OAuth grants): ending one, from their settings. The rule is the one of personal tokens: the
// person it belongs to, or an owner or admin of the workspace; somebody else's is a 404 that does not say it exists.
// Listing is `listMcpAccess` (personal.ts).
import { mcpGrant } from '@torch/shared/db/schema';
import { type Actor, canManageMcpGrant } from '@torch/shared/permissions';
import { and, eq } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { lockPerson, revokeGrant } from '../oauth/grants.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';

/**
 * Revokes the connection and every token of it: from the next call on they are refused, and its refresh token is dead.
 * Revoking again is a success that keeps the first time. The role is read as the database says it now, inside the
 * transaction; the connection's person is locked first (the order everything that writes credentials uses), so a
 * revocation never waits for a deactivation in a circle.
 */
export async function revokeConnection(
  orm: Orm,
  actor: Actor,
  grantId: string,
  opts: { now?: () => Date } = {},
): Promise<ServiceResult<void>> {
  if (!isUuid(grantId)) return refuse('not_found', 404);
  const at = (opts.now ?? (() => new Date()))();

  return orm.transaction(async (tx) => {
    // Unlocked, only to learn whose connection it is.
    const [found] = await tx
      .select({ memberId: mcpGrant.memberId })
      .from(mcpGrant)
      .where(and(eq(mcpGrant.workspaceId, actor.workspaceId), eq(mcpGrant.id, grantId)));
    if (!found) return refuse('not_found', 404);

    await lockPerson(tx, actor.workspaceId, found.memberId);
    const [row] = await tx
      .select()
      .from(mcpGrant)
      .where(and(eq(mcpGrant.workspaceId, actor.workspaceId), eq(mcpGrant.id, grantId)))
      .for('update');
    if (!row) return refuse('not_found', 404);
    const now = await currentActor(tx, actor);
    if (!now || !canManageMcpGrant(now, row)) return refuse('not_found', 404);

    await revokeGrant(tx, {
      workspaceId: actor.workspaceId,
      grantId,
      at,
      actorMemberId: actor.memberId,
      reason: row.memberId === actor.memberId ? 'person_revoked' : 'admin_revoked',
    });
    return succeed(undefined);
  });
}
