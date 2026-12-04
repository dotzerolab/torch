// Bearer authentication of /api/v1: `Authorization: Bearer trch_...` and nothing else. A cookie, a session token, a
// header of another scheme or a second header is no credential here, and every failure is the same `null`, so an
// answer never says whether a token exists, was revoked or belonged to a deactivated account.
//
// The cookie API does the opposite and ignores `Authorization` entirely (app.ts mounts it behind the session resolver,
// and a test sends a valid token to every one of its endpoints). The two credentials never cross.
import { member, serviceToken } from '@torch/shared/db/schema';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { hashToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import { type ClientActor, loadClientActor } from '../permissions/load-actor.ts';
import { isWellFormedServiceToken } from './token-format.ts';

/** Who a valid token is: the account as an actor (always a guest, client `api`) and the token that was used. */
export type ServiceCaller = {
  actor: ClientActor;
  accountId: string;
  tokenId: string;
  rateLimitPerMinute: number;
};

/** One space, nothing before or after; the scheme is case-insensitive (RFC 9110). Two headers arrive joined with ", " and fail here. */
const BEARER = /^[Bb][Ee][Aa][Rr][Ee][Rr] (\S+)$/;
/** `last_used_at` is written at most this often per token: the column is for an admin to read, not an access log. */
const STAMP_INTERVAL_MS = 60_000;

export function createServiceTokenAuth(deps: { orm: Orm; now?: () => Date }): {
  authenticate(req: Request): Promise<ServiceCaller | null>;
} {
  const now = deps.now ?? (() => new Date());

  return {
    async authenticate(req) {
      const secret = BEARER.exec(req.headers.get('authorization') ?? '')?.[1];
      // The shape is checked before anything is hashed or queried: garbage costs nothing.
      if (!isWellFormedServiceToken(secret)) return null;

      const [row] = await deps.orm
        .select({
          tokenId: serviceToken.id,
          workspaceId: serviceToken.workspaceId,
          memberId: serviceToken.memberId,
          rateLimitPerMinute: serviceToken.rateLimitPerMinute,
          lastUsedAt: serviceToken.lastUsedAt,
        })
        .from(serviceToken)
        .innerJoin(
          member,
          and(
            eq(member.workspaceId, serviceToken.workspaceId),
            eq(member.id, serviceToken.memberId),
          ),
        )
        .where(
          and(
            eq(serviceToken.tokenHash, hashToken(secret)),
            isNull(serviceToken.revokedAt),
            eq(member.kind, 'service'),
            isNull(member.deactivatedAt),
          ),
        )
        .limit(1);
      if (!row) return null;

      const actor = await loadClientActor(
        deps.orm,
        row.workspaceId,
        row.memberId,
        'api',
        'service',
      );
      if (!actor) return null;

      const at = now();
      const staleBefore = new Date(at.getTime() - STAMP_INTERVAL_MS);
      if (!row.lastUsedAt || row.lastUsedAt < staleBefore) {
        // Conditional on the stored value, not only on what was just read: two calls racing stamp once, and a clock
        // that went back (a restart, a second process) never moves the time backwards.
        await deps.orm
          .update(serviceToken)
          .set({ lastUsedAt: at })
          .where(
            and(
              eq(serviceToken.id, row.tokenId),
              or(isNull(serviceToken.lastUsedAt), lt(serviceToken.lastUsedAt, staleBefore)),
            ),
          );
      }
      return {
        actor,
        accountId: row.memberId,
        tokenId: row.tokenId,
        rateLimitPerMinute: row.rateLimitPerMinute,
      };
    },
  };
}
