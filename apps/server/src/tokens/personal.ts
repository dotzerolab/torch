// Personal access tokens: a person makes a token in their settings, sees it once, lists their tokens and
// connections and revokes them. An owner or admin lists and revokes every member's (metadata only: never a secret,
// never what a call carried). Every function decides through the shared permission module on the actor as the
// database says it right now, writes in ONE transaction together with its audit row (ids, scopes and counts only: a
// token's name is free text and stays out of the log) and answers a `ServiceResult`.
//
// The secret exists in clear in one place: the answer of `createPersonalToken`, built from a local variable that
// leaves this function only inside that answer. The database gets the SHA-256, the log gets nothing.
//
// Somebody else's token is a 404, never a 403: the answer does not say that the token exists.
import { mcpGrant, member, memberToken } from '@torch/shared/db/schema';
import {
  createPersonalTokenInput,
  ENDED_ACCESS_VISIBLE_DAYS,
  MAX_LIVE_PERSONAL_TOKENS,
  type McpGrantDto,
  type MemberTokenDto,
} from '@torch/shared/mcp-access';
import { allowedScopes, MCP_SCOPES, type McpScope, OFFERED_SCOPES } from '@torch/shared/mcp-scopes';
import { type Actor, canManageMemberToken, canSeeAllMcpAccess } from '@torch/shared/permissions';
import { and, count, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { recordAudit } from '../audit/log.ts';
import type { Orm } from '../db.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';
import { generateSecret } from './format.ts';

const DAY_MS = 86_400_000;
/** The most rows of one kind a list shows: an admin's view of a big workspace stays one page. */
const LIST_LIMIT = 500;

type Options = { now?: () => Date };

const iso = (date: Date | null): string | null => date?.toISOString() ?? null;
const isScope = (word: string): word is McpScope =>
  (MCP_SCOPES as readonly string[]).includes(word);

function toTokenDto(row: typeof memberToken.$inferSelect): MemberTokenDto {
  return {
    id: row.id,
    memberId: row.memberId,
    name: row.name ?? '',
    prefix: row.prefix,
    scopes: row.scopes.filter(isScope),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
  };
}

function toGrantDto(row: typeof mcpGrant.$inferSelect): McpGrantDto {
  return {
    id: row.id,
    memberId: row.memberId,
    clientName: row.clientName,
    clientKind: row.clientKind === 'dcr' ? 'dcr' : 'cimd',
    redirectHost: row.redirectHost,
    scopes: row.scopes.filter(isScope),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
  };
}

/**
 * Makes a personal token for the actor. The scopes must be ones the actor's role may hold (`allowedScopes`, on the role
 * as the database says it now), and a person holds at most `MAX_LIVE_PERSONAL_TOKENS` live tokens: the member row is
 * locked, so twenty calls at once make twenty tokens, never twenty-one. The secret is in this answer only.
 */
export async function createPersonalToken(
  orm: Orm,
  actor: Actor,
  input: unknown,
  opts: Options & { offered?: readonly McpScope[] } = {},
): Promise<ServiceResult<{ token: MemberTokenDto; secret: string }>> {
  const parsed = createPersonalTokenInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400);
  const { name, scopes, expiresInDays } = parsed.data;
  const at = (opts.now ?? (() => new Date()))();
  const offered = opts.offered ?? OFFERED_SCOPES;

  return orm.transaction(async (tx) => {
    // The person's row first: it serializes their calls, and the role is read under the lock.
    await tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, actor.memberId)))
      .for('no key update');
    const now = await currentActor(tx, actor);
    if (!now) return refuse('forbidden', 403);

    const allowed = new Set(allowedScopes(now.role, offered));
    if (!scopes.every((scope) => allowed.has(scope))) return refuse('scope_not_allowed', 422);

    const [live] = await tx
      .select({ n: count() })
      .from(memberToken)
      .where(
        and(
          eq(memberToken.workspaceId, actor.workspaceId),
          eq(memberToken.memberId, actor.memberId),
          eq(memberToken.kind, 'personal'),
          isNull(memberToken.revokedAt),
          gt(memberToken.expiresAt, at),
        ),
      );
    if ((live?.n ?? 0) >= MAX_LIVE_PERSONAL_TOKENS) return refuse('too_many_tokens', 422);

    const made = generateSecret('personal');
    const [row] = await tx
      .insert(memberToken)
      .values({
        workspaceId: actor.workspaceId,
        memberId: actor.memberId,
        kind: 'personal',
        name,
        prefix: made.prefix,
        tokenHash: made.hash,
        scopes,
        createdBy: actor.memberId,
        createdAt: at,
        expiresAt: new Date(at.getTime() + expiresInDays * DAY_MS),
      })
      .returning();
    if (!row) throw new Error('token insert returned no row');
    await recordAudit(tx, {
      workspaceId: actor.workspaceId,
      actorMemberId: actor.memberId,
      action: 'personal_token.created',
      targetType: 'member_token',
      targetId: row.id,
      metadata: { scopes: scopes.join(' '), expiresInDays },
    });
    return succeed({ token: toTokenDto(row), secret: made.secret });
  });
}

/**
 * The actor's own personal tokens and connections, newest first: live ones, and ones that ended (revoked or expired)
 * less than 90 days ago, which is how long the cleanup keeps them. With `all` an owner or admin gets every member's;
 * anybody else gets 403. With `memberId` they get that one member's, filtered in the query (so a big workspace's other
 * rows never push them out of the page): the rule and the refusals are those of the call history
 * (`listMcpCalls`): somebody else's for a member or guest, an id that is nobody, and a member of another workspace are
 * one answer, 404.
 */
export async function listMcpAccess(
  orm: Orm,
  actor: Actor,
  opts: { all?: boolean; memberId?: string | undefined },
  env: Options = {},
): Promise<ServiceResult<{ tokens: MemberTokenDto[]; connections: McpGrantDto[] }>> {
  if (opts.memberId !== undefined) {
    if (!isUuid(opts.memberId)) return refuse('not_found', 404);
    if (!canManageMemberToken(actor, { workspaceId: actor.workspaceId, memberId: opts.memberId })) {
      return refuse('not_found', 404);
    }
    const [exists] = await orm
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, opts.memberId)))
      .limit(1);
    if (!exists) return refuse('not_found', 404);
  } else if (opts.all && !canSeeAllMcpAccess(actor)) {
    return refuse('forbidden', 403);
  }
  const only = opts.memberId ?? (opts.all ? undefined : actor.memberId);
  const at = (env.now ?? (() => new Date()))();
  const since = new Date(at.getTime() - ENDED_ACCESS_VISIBLE_DAYS * DAY_MS);

  // `least` ignores a null: a row never revoked ends when it expires, a revoked one when it was revoked (or earlier
  // when it expired first).
  const recent = (revokedAt: AnyPgColumn, expiresAt: AnyPgColumn) =>
    sql`least(${revokedAt}, ${expiresAt}) > ${since}`;

  const [tokens, grants] = await Promise.all([
    orm
      .select()
      .from(memberToken)
      .where(
        and(
          eq(memberToken.workspaceId, actor.workspaceId),
          eq(memberToken.kind, 'personal'),
          only ? eq(memberToken.memberId, only) : undefined,
          recent(memberToken.revokedAt, memberToken.expiresAt),
        ),
      )
      .orderBy(desc(memberToken.createdAt), desc(memberToken.id))
      .limit(LIST_LIMIT),
    orm
      .select()
      .from(mcpGrant)
      .where(
        and(
          eq(mcpGrant.workspaceId, actor.workspaceId),
          only ? eq(mcpGrant.memberId, only) : undefined,
          recent(mcpGrant.revokedAt, mcpGrant.expiresAt),
        ),
      )
      .orderBy(desc(mcpGrant.createdAt), desc(mcpGrant.id))
      .limit(LIST_LIMIT),
  ]);
  return succeed({ tokens: tokens.map(toTokenDto), connections: grants.map(toGrantDto) });
}

/**
 * Revokes a personal token: from the next call on it is refused. Revoking it again is a success that keeps the first
 * time. A token that is not the actor's (and the actor is no owner or admin of its workspace), that is of another
 * workspace, or that does not exist is one answer: 404.
 */
export async function revokePersonalToken(
  orm: Orm,
  actor: Actor,
  tokenId: string,
  opts: Options = {},
): Promise<ServiceResult<void>> {
  if (!isUuid(tokenId)) return refuse('not_found', 404);
  const at = (opts.now ?? (() => new Date()))();

  return orm.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(memberToken)
      .where(
        and(
          eq(memberToken.workspaceId, actor.workspaceId),
          eq(memberToken.id, tokenId),
          eq(memberToken.kind, 'personal'),
        ),
      )
      .for('update');
    if (!row) return refuse('not_found', 404);
    // The role as the database says it now: an admin demoted since the request began no longer revokes others'.
    const now = await currentActor(tx, actor);
    if (!now || !canManageMemberToken(now, row)) return refuse('not_found', 404);

    if (!row.revokedAt) {
      await tx.update(memberToken).set({ revokedAt: at }).where(eq(memberToken.id, row.id));
      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: 'personal_token.revoked',
        targetType: 'member_token',
        targetId: row.id,
        // Whose token it was, when somebody else revoked it.
        metadata: row.memberId === actor.memberId ? {} : { ownerId: row.memberId },
      });
    }
    return succeed(undefined);
  });
}
