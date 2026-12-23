// Ending a connection: the one place that sets `revoked_at` on a grant and on every token under it, so the token
// endpoint (a replayed code, a reused refresh token), the revocation endpoint and a person's own "disconnect" end a
// connection the same way and write the same audit row.
import { mcpGrant, member, memberToken } from '@torch/shared/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { recordAudit } from '../audit/log.ts';
import type { Tx } from '../db.ts';

/**
 * Takes the person's member row (`for no key update`, the lock every writer of their credentials takes), and returns
 * what the database says about them. Always the first lock of a transaction: a deactivation updates tokens, then
 * grants, so a revocation that takes grant rows first and the person never could wait for it in a circle.
 */
export async function lockPerson(tx: Tx, workspaceId: string, memberId: string) {
  const [person] = await tx
    .select({ role: member.role, kind: member.kind, deactivatedAt: member.deactivatedAt })
    .from(member)
    .where(and(eq(member.workspaceId, workspaceId), eq(member.id, memberId)))
    .for('no key update');
  return person;
}

export type RevokeReason = 'code_replay' | 'client_revoked' | 'person_revoked' | 'admin_revoked';

/**
 * Revokes the grant and every live token of it, and records why. Idempotent: a grant that is already revoked keeps its
 * first time and gets no second audit row, but its tokens are swept again (a token made by a request that raced the
 * revocation is caught here). `reuse` writes `mcp_grant.refresh_reuse_detected` instead of `mcp_grant.revoked`.
 * `actorMemberId` is the person who did it, or null when the server did (a replay, a reuse).
 */
export async function revokeGrant(
  tx: Tx,
  input: {
    workspaceId: string;
    grantId: string;
    at: Date;
    actorMemberId: string | null;
    reason: RevokeReason | 'refresh_reuse';
  },
): Promise<boolean> {
  const { workspaceId, grantId, at } = input;
  const ended = await tx
    .update(mcpGrant)
    .set({ revokedAt: at })
    .where(
      and(
        eq(mcpGrant.workspaceId, workspaceId),
        eq(mcpGrant.id, grantId),
        isNull(mcpGrant.revokedAt),
      ),
    )
    .returning({ id: mcpGrant.id, memberId: mcpGrant.memberId });
  await tx
    .update(memberToken)
    .set({ revokedAt: at })
    .where(
      and(
        eq(memberToken.workspaceId, workspaceId),
        eq(memberToken.grantId, grantId),
        isNull(memberToken.revokedAt),
      ),
    );
  const grant = ended[0];
  if (!grant) return false;

  await recordAudit(tx, {
    workspaceId,
    actorMemberId: input.actorMemberId,
    action:
      input.reason === 'refresh_reuse' ? 'mcp_grant.refresh_reuse_detected' : 'mcp_grant.revoked',
    targetType: 'mcp_grant',
    targetId: grantId,
    metadata:
      input.reason === 'refresh_reuse'
        ? { ownerId: grant.memberId }
        : { reason: input.reason, ownerId: grant.memberId },
  });
  return true;
}
