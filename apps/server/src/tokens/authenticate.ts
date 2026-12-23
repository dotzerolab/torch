// Bearer authentication of /mcp: `Authorization: Bearer trchp_...` (a personal token) or `trcha_...` (the access token
// of a connection), and nothing else. A cookie, a session token, a service token, a refresh token, a header of another
// scheme or a second header is no credential here, and every failure is the same `null`: the answer never says whether
// a token exists, was revoked, expired, or belonged to a person who left.
//
// Nothing is remembered between calls. Each call reads the token, the person and their role again, so a revoked
// token, a deactivated member and a demoted admin take effect at the very next call. The secret is never logged and
// never stored: only its hash reaches the database.
import { mcpGrant, member, memberToken } from '@torch/shared/db/schema';
import {
  effectiveScopes,
  MCP_SCOPES,
  type McpScope,
  OFFERED_SCOPES,
} from '@torch/shared/mcp-scopes';
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm';
import { hashToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import { type ClientActor, loadClientActor } from '../permissions/load-actor.ts';
import { isWellFormedSecret } from './format.ts';

/** Who a valid token is: the person as an actor (client `mcp`, with the client name), and what the token may use. */
export type McpCaller = {
  actor: ClientActor;
  tokenId: string;
  grantId: string | null;
  kind: 'personal' | 'oauth';
  /** The granted scopes the person's role allows right now. Never empty. */
  scopes: McpScope[];
  clientName: string;
  rateLimitPerMinute: number;
};

/** One space, nothing before or after; the scheme is case-insensitive (RFC 9110). Two headers arrive joined with ", " and fail here. */
const BEARER = /^[Bb][Ee][Aa][Rr][Ee][Rr] (\S+)$/;
/** `last_used_at` is written at most this often per token and per connection: the column is for a person to read. */
const STAMP_INTERVAL_MS = 60_000;
/** The longest client name the activity, event and call tables hold (characters, as Postgres counts them). */
const CLIENT_NAME_MAX = 64;

const isScope = (word: string): word is McpScope =>
  (MCP_SCOPES as readonly string[]).includes(word);
const knownScopes = (stored: readonly string[]): McpScope[] => stored.filter(isScope);

export function createMemberTokenAuth(deps: {
  orm: Orm;
  now?: () => Date;
  /** Only a test widens it (to prove `admin` is cut by the role at the call). */
  offered?: readonly McpScope[];
}): { authenticate(req: Request): Promise<McpCaller | null> } {
  const now = deps.now ?? (() => new Date());
  const offered = deps.offered ?? OFFERED_SCOPES;

  return {
    async authenticate(req) {
      const secret = BEARER.exec(req.headers.get('authorization') ?? '')?.[1];
      // The shape is checked before anything is hashed or queried: garbage costs nothing.
      const kind = isWellFormedSecret('personal', secret)
        ? 'personal'
        : isWellFormedSecret('access', secret)
          ? 'oauth'
          : null;
      if (kind === null || secret === undefined) return null;

      const at = now();
      const [row] = await deps.orm
        .select({
          tokenId: memberToken.id,
          workspaceId: memberToken.workspaceId,
          memberId: memberToken.memberId,
          kind: memberToken.kind,
          name: memberToken.name,
          scopes: memberToken.scopes,
          rateLimitPerMinute: memberToken.rateLimitPerMinute,
          tokenLastUsedAt: memberToken.lastUsedAt,
          grantId: mcpGrant.id,
          grantName: mcpGrant.clientName,
          grantScopes: mcpGrant.scopes,
          grantRevokedAt: mcpGrant.revokedAt,
          grantExpiresAt: mcpGrant.expiresAt,
          grantLastUsedAt: mcpGrant.lastUsedAt,
        })
        .from(memberToken)
        .innerJoin(
          member,
          and(eq(member.workspaceId, memberToken.workspaceId), eq(member.id, memberToken.memberId)),
        )
        .leftJoin(
          mcpGrant,
          and(
            eq(mcpGrant.workspaceId, memberToken.workspaceId),
            eq(mcpGrant.id, memberToken.grantId),
          ),
        )
        .where(
          and(
            eq(memberToken.tokenHash, hashToken(secret)),
            isNull(memberToken.revokedAt),
            gt(memberToken.expiresAt, at),
            eq(member.kind, 'person'),
            isNull(member.deactivatedAt),
          ),
        )
        .limit(1);
      if (!row) return null;
      // The prefix of the secret must say what the row says: a personal secret is never an access token.
      if (row.kind !== kind) return null;

      let granted = knownScopes(row.scopes);
      let clientName: string;
      if (row.kind === 'oauth') {
        // An access token lives and dies with its connection, and never exceeds what the connection was granted.
        if (row.grantId === null || row.grantName === null || row.grantScopes === null) return null;
        if (row.grantRevokedAt !== null) return null;
        if (row.grantExpiresAt === null || row.grantExpiresAt <= at) return null;
        const ofGrant = new Set(knownScopes(row.grantScopes));
        granted = granted.filter((scope) => ofGrant.has(scope));
        clientName = row.grantName;
      } else {
        if (row.grantId !== null || row.name === null) return null;
        clientName = Array.from(row.name).slice(0, CLIENT_NAME_MAX).join('');
      }

      // The person is reloaded at every call: a role change reaches the very next one.
      const actor = await loadClientActor(deps.orm, row.workspaceId, row.memberId, 'mcp', 'person');
      if (!actor) return null;
      const scopes = effectiveScopes(granted, actor.role, offered);
      if (scopes.length === 0) return null;

      const staleBefore = new Date(at.getTime() - STAMP_INTERVAL_MS);
      if (!row.tokenLastUsedAt || row.tokenLastUsedAt < staleBefore) {
        // Conditional on the stored value, not only on what was just read: two calls racing stamp once, and a clock
        // that went back (a restart, a second process) never moves the time backwards.
        await deps.orm
          .update(memberToken)
          .set({ lastUsedAt: at })
          .where(
            and(
              eq(memberToken.id, row.tokenId),
              or(isNull(memberToken.lastUsedAt), lt(memberToken.lastUsedAt, staleBefore)),
            ),
          );
      }
      if (row.grantId !== null && (!row.grantLastUsedAt || row.grantLastUsedAt < staleBefore)) {
        await deps.orm
          .update(mcpGrant)
          .set({ lastUsedAt: at })
          .where(
            and(
              eq(mcpGrant.id, row.grantId),
              or(isNull(mcpGrant.lastUsedAt), lt(mcpGrant.lastUsedAt, staleBefore)),
            ),
          );
      }

      return {
        actor: { ...actor, clientName },
        tokenId: row.tokenId,
        grantId: row.grantId,
        kind: row.kind,
        scopes,
        clientName,
        rateLimitPerMinute: row.rateLimitPerMinute,
      };
    },
  };
}
