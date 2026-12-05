// Service accounts and their bearer tokens (P1i): the admin side. An account is a `member` of kind `service` (always a
// guest, with a reserved address and a generated `svc-` handle) listed in the teams an admin chose, so every existing
// permission rule applies to it unchanged: it reads the teams it is listed in and edits only what it created. Tokens
// are the way in; this module makes them, shows them (prefix and last use, never the secret or the hash) and revokes
// them. Every function decides through the shared permission module on the actor as the database says it right now,
// writes in ONE transaction together with its audit row (ids and counts only) and answers a `ServiceResult`.
//
// Locks: the account row first (`no key update`, so two calls on one account queue), then the team rows in id order.
// That is the order the team services use (team row, then member row) wherever both are touched, and the generic
// team and member paths refuse a service account before they lock its row, so the two sides cannot wait on each other.
//
// The in-transaction functions at the top (`lockTeams`, `insertServiceAccountRows`, `insertServiceToken`, ...) carry no
// actor: the operator command line calls them with `actorMemberId: null`, because shell access to the instance is its
// authority (as for `bootstrap`).
import { randomBytes, randomUUID } from 'node:crypto';
import { member, serviceToken, team, teamMember } from '@torch/shared/db/schema';
import {
  MAX_LIVE_TOKENS,
  SERVICE_EMAIL_DOMAIN,
  type ServiceAccountCreateInput,
  type ServiceTokenCreateInput,
  serviceAccountCreateInput,
  serviceAccountTeamsInput,
  serviceTokenCreateInput,
} from '@torch/shared/mutations/admin';
import {
  type Actor,
  canAssignTeamToServiceAccount,
  canManageServiceAccounts,
  type TeamAccess,
} from '@torch/shared/permissions';
import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/log.ts';
import type { Orm, Tx } from '../db.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { isUniqueViolation } from '../util/pg-error.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';
import { generateServiceToken } from '../v1/token-format.ts';
import type { ServiceAccountDto, ServiceTokenDto } from './dto.ts';

/** Who acted: an admin, or `null` for the operator command line. */
export type Scope = { workspaceId: string; actorMemberId: string | null };

/** Orm and Tx both read; the readers below do not care which one they get. */
type Reader = Pick<Orm, 'select'>;

/** How often a create runs again when the generated handle was taken meanwhile (one in four billion per try). */
const HANDLE_ATTEMPTS = 3;

const iso = (date: Date | null): string | null => date?.toISOString() ?? null;

// ---- reading ----

/**
 * The service accounts of a workspace (or one of them) with their teams and tokens, oldest first. `visible` keeps a
 * team out of `teamIds` when the caller may not see it: an admin never learns the id of a private team they are not in.
 */
export async function readServiceAccounts(
  reader: Reader,
  workspaceId: string,
  opts: { accountId?: string; visible?: (team: TeamAccess) => boolean } = {},
): Promise<ServiceAccountDto[]> {
  const accounts = await reader
    .select({
      id: member.id,
      name: member.name,
      handle: member.handle,
      createdAt: member.createdAt,
      deactivatedAt: member.deactivatedAt,
    })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        eq(member.kind, 'service'),
        opts.accountId ? eq(member.id, opts.accountId) : undefined,
      ),
    )
    .orderBy(asc(member.createdAt), asc(member.id));
  if (accounts.length === 0) return [];
  const ids = accounts.map((account) => account.id);

  const memberships = await reader
    .select({
      memberId: teamMember.memberId,
      teamId: team.id,
      workspaceId: team.workspaceId,
      private: team.private,
    })
    .from(teamMember)
    .innerJoin(team, eq(team.id, teamMember.teamId))
    .where(and(eq(teamMember.workspaceId, workspaceId), inArray(teamMember.memberId, ids)))
    .orderBy(asc(team.key));
  const tokens = await reader
    .select()
    .from(serviceToken)
    .where(and(eq(serviceToken.workspaceId, workspaceId), inArray(serviceToken.memberId, ids)))
    .orderBy(asc(serviceToken.createdAt), asc(serviceToken.id));

  return accounts.map((account) => ({
    id: account.id,
    name: account.name,
    handle: account.handle,
    teamIds: memberships
      .filter(
        (row) =>
          row.memberId === account.id &&
          (opts.visible?.({ id: row.teamId, workspaceId: row.workspaceId, private: row.private }) ??
            true),
      )
      .map((row) => row.teamId),
    createdAt: account.createdAt.toISOString(),
    deactivatedAt: iso(account.deactivatedAt),
    tokens: tokens.filter((row) => row.memberId === account.id).map(toTokenDto),
  }));
}

function toTokenDto(row: typeof serviceToken.$inferSelect): ServiceTokenDto {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    rateLimitPerMinute: row.rateLimitPerMinute,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: iso(row.lastUsedAt),
    revokedAt: iso(row.revokedAt),
  };
}

// ---- in-transaction building blocks (no actor) ----

/**
 * The team rows of this workspace named by `teamIds`, locked in id order. Null when one of them is not in the
 * workspace (unknown, or of another workspace): the caller answers `not_found` without telling which.
 */
export async function lockTeams(
  tx: Tx,
  workspaceId: string,
  teamIds: readonly string[],
): Promise<Map<string, TeamAccess> | null> {
  if (teamIds.length === 0) return new Map();
  const rows = await tx
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private })
    .from(team)
    .where(and(eq(team.workspaceId, workspaceId), inArray(team.id, [...teamIds])))
    .orderBy(asc(team.id))
    .for('no key update');
  if (rows.length !== new Set(teamIds).size) return null;
  return new Map(rows.map((row) => [row.id, row]));
}

/** The account row of this workspace, locked; null for an id that is not a service account in it. */
async function lockAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
): Promise<{ id: string; deactivatedAt: Date | null } | null> {
  const [row] = await tx
    .select({ id: member.id, deactivatedAt: member.deactivatedAt })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, workspaceId),
        eq(member.id, accountId),
        eq(member.kind, 'service'),
      ),
    )
    .for('no key update');
  return row ?? null;
}

/** Inserts the member, its team rows and the audit row; the teams must already be locked and checked. */
export async function insertServiceAccountRows(
  tx: Tx,
  scope: Scope,
  input: { name: string; teamIds: readonly string[] },
): Promise<string> {
  const accountId = randomUUID();
  await tx.insert(member).values({
    id: accountId,
    workspaceId: scope.workspaceId,
    email: `${accountId}@${SERVICE_EMAIL_DOMAIN}`,
    name: input.name,
    handle: `svc-${randomBytes(4).toString('hex')}`,
    role: 'guest',
    kind: 'service',
  });
  if (input.teamIds.length > 0) {
    await tx.insert(teamMember).values(
      input.teamIds.map((teamId) => ({
        workspaceId: scope.workspaceId,
        teamId,
        memberId: accountId,
      })),
    );
  }
  await recordAudit(tx, {
    workspaceId: scope.workspaceId,
    actorMemberId: scope.actorMemberId,
    action: 'service_account.created',
    targetType: 'service_account',
    targetId: accountId,
    metadata: { teamCount: input.teamIds.length },
  });
  return accountId;
}

/** Runs `attempt` again when the generated handle collided with one that was taken meanwhile. */
export async function withHandleRetries<T>(attempt: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      if (n < HANDLE_ATTEMPTS && isUniqueViolation(error, 'member_workspace_handle_unique'))
        continue;
      throw error;
    }
  }
}

/**
 * Makes a token for an account: the secret is in the answer and nowhere else. A deactivated account and an account
 * that already holds the most live tokens are refused (`invalid_input`); an id that is no service account is 404.
 */
export async function insertServiceToken(
  tx: Tx,
  scope: Scope,
  accountId: string,
  input: ServiceTokenCreateInput,
  now?: Date,
): Promise<ServiceResult<{ token: ServiceTokenDto; secret: string }>> {
  const account = await lockAccount(tx, scope.workspaceId, accountId);
  if (!account) return refuse('not_found', 404);
  if (account.deactivatedAt) return refuse('invalid_input', 400);
  const [live] = await tx
    .select({ live: count() })
    .from(serviceToken)
    .where(and(eq(serviceToken.memberId, accountId), isNull(serviceToken.revokedAt)));
  if ((live?.live ?? 0) >= MAX_LIVE_TOKENS) return refuse('invalid_input', 400);

  const generated = generateServiceToken();
  const [row] = await tx
    .insert(serviceToken)
    .values({
      workspaceId: scope.workspaceId,
      memberId: accountId,
      name: input.name,
      prefix: generated.prefix,
      tokenHash: generated.hash,
      createdBy: scope.actorMemberId,
      ...(input.rateLimitPerMinute === undefined
        ? {}
        : { rateLimitPerMinute: input.rateLimitPerMinute }),
      ...(now ? { createdAt: now } : {}),
    })
    .returning();
  if (!row) throw new Error('service token insert returned no row');
  await recordAudit(tx, {
    workspaceId: scope.workspaceId,
    actorMemberId: scope.actorMemberId,
    action: 'service_token.created',
    targetType: 'service_token',
    targetId: row.id,
    metadata: { accountId },
  });
  return succeed({ token: toTokenDto(row), secret: generated.secret });
}

/** Revokes one token of an account. A second call keeps the first time and writes nothing. */
export async function revokeServiceTokenRow(
  tx: Tx,
  scope: Scope,
  accountId: string,
  tokenId: string,
): Promise<ServiceResult<{ token: ServiceTokenDto }>> {
  const [row] = await tx
    .select()
    .from(serviceToken)
    .where(
      and(
        eq(serviceToken.workspaceId, scope.workspaceId),
        eq(serviceToken.memberId, accountId),
        eq(serviceToken.id, tokenId),
      ),
    )
    .for('no key update');
  if (!row) return refuse('not_found', 404);
  if (row.revokedAt) return succeed({ token: toTokenDto(row) });

  const [revoked] = await tx
    .update(serviceToken)
    .set({ revokedAt: sql`clock_timestamp()` })
    .where(eq(serviceToken.id, row.id))
    .returning();
  if (!revoked) throw new Error('service token update returned no row');
  await recordAudit(tx, {
    workspaceId: scope.workspaceId,
    actorMemberId: scope.actorMemberId,
    action: 'service_token.revoked',
    targetType: 'service_token',
    targetId: row.id,
    metadata: { accountId },
  });
  return succeed({ token: toTokenDto(revoked) });
}

// ---- the admin functions (an actor) ----

/** The teams of the actor as the database says right now, or the refusal when they may no longer manage accounts. */
async function stillManager(tx: Tx, actor: Actor): Promise<Actor | null> {
  const now = await currentActor(tx, actor);
  return now && canManageServiceAccounts(now) ? now : null;
}

const scopeOf = (actor: Actor): Scope => ({
  workspaceId: actor.workspaceId,
  actorMemberId: actor.memberId,
});

/**
 * Makes an account listed in 1 to 10 teams the actor can see (`not_found` for any other id: unknown, of another
 * workspace, or a private team they are not in, all alike). The answer carries no secret: tokens are made one by one.
 */
export async function createServiceAccount(
  orm: Orm,
  actor: Actor,
  input: ServiceAccountCreateInput,
): Promise<ServiceResult<{ account: ServiceAccountDto }>> {
  // The type says "validated", the function does not rely on it.
  const parsed = serviceAccountCreateInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400);
  if (!canManageServiceAccounts(actor)) return refuse('forbidden', 403);
  const { name, teamIds } = parsed.data;

  return withHandleRetries(() =>
    orm.transaction(async (tx) => {
      const teams = await lockTeams(tx, actor.workspaceId, teamIds);
      const now = await stillManager(tx, actor);
      if (!now) return refuse('forbidden', 403);
      // A team that is private to the actor, unknown or of another workspace answers alike: not found.
      if (!teams || ![...teams.values()].every((row) => canAssignTeamToServiceAccount(now, row))) {
        return refuse('not_found', 404);
      }
      const accountId = await insertServiceAccountRows(tx, scopeOf(actor), { name, teamIds });
      const [account] = await readServiceAccounts(tx, actor.workspaceId, {
        accountId,
        visible: (row) => canAssignTeamToServiceAccount(now, row),
      });
      if (!account) throw new Error('service account vanished inside its own transaction');
      return succeed({ account });
    }),
  );
}

/**
 * Replaces the teams of an account with `teamIds`. Teams the actor cannot see are outside the call: one already on
 * the account stays (it is not listed to them and cannot be removed by them), one that is not is `not_found`.
 * Removing a team removes the row, so the account's next list of that team's issues is empty.
 */
export async function setServiceAccountTeams(
  orm: Orm,
  actor: Actor,
  accountId: string,
  teamIds: string[],
): Promise<ServiceResult<{ account: ServiceAccountDto }>> {
  const parsed = serviceAccountTeamsInput.safeParse({ teamIds });
  if (!parsed.success) return refuse('invalid_input', 400);
  if (!canManageServiceAccounts(actor)) return refuse('forbidden', 403);
  if (!isUuid(accountId)) return refuse('not_found', 404);
  const wanted = new Set(parsed.data.teamIds);

  return orm.transaction(async (tx) => {
    const account = await lockAccount(tx, actor.workspaceId, accountId);
    if (!account) return refuse('not_found', 404);
    const listed = new Set(
      (
        await tx
          .select({ teamId: teamMember.teamId })
          .from(teamMember)
          .where(eq(teamMember.memberId, accountId))
      ).map((row) => row.teamId),
    );
    const teams = await lockTeams(tx, actor.workspaceId, [...new Set([...wanted, ...listed])]);
    const now = await stillManager(tx, actor);
    if (!now) return refuse('forbidden', 403);
    if (!teams) return refuse('not_found', 404);

    const mayList = (teamId: string) => {
      const row = teams.get(teamId);
      return row !== undefined && canAssignTeamToServiceAccount(now, row);
    };
    const toAdd = [...wanted].filter((teamId) => !listed.has(teamId));
    if (!toAdd.every(mayList)) return refuse('not_found', 404);
    const toRemove = [...listed].filter((teamId) => !wanted.has(teamId) && mayList(teamId));

    if (toAdd.length > 0) {
      await tx
        .insert(teamMember)
        .values(
          toAdd.map((teamId) => ({ workspaceId: actor.workspaceId, teamId, memberId: accountId })),
        );
    }
    if (toRemove.length > 0) {
      await tx
        .delete(teamMember)
        .where(and(eq(teamMember.memberId, accountId), inArray(teamMember.teamId, toRemove)));
    }
    if (toAdd.length > 0 || toRemove.length > 0) {
      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: 'service_account.teams_changed',
        targetType: 'service_account',
        targetId: accountId,
        metadata: { added: toAdd.length, removed: toRemove.length },
      });
    }
    const [updated] = await readServiceAccounts(tx, actor.workspaceId, {
      accountId,
      visible: (row) => canAssignTeamToServiceAccount(now, row),
    });
    if (!updated) throw new Error('service account vanished inside its own transaction');
    return succeed({ account: updated });
  });
}

/** Makes a token for an account; the secret is in this answer only. */
export async function createServiceToken(
  orm: Orm,
  actor: Actor,
  accountId: string,
  input: ServiceTokenCreateInput,
  now?: Date,
): Promise<ServiceResult<{ token: ServiceTokenDto; secret: string }>> {
  const parsed = serviceTokenCreateInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400);
  if (!canManageServiceAccounts(actor)) return refuse('forbidden', 403);
  if (!isUuid(accountId)) return refuse('not_found', 404);

  return orm
    .transaction(async (tx) => {
      // The account row is locked inside `insertServiceToken`, so the manager check and the write see one state.
      const result = await insertServiceToken(tx, scopeOf(actor), accountId, parsed.data, now);
      if (!result.ok) return result;
      if (!(await stillManager(tx, actor))) throw new Abort(refuse('forbidden', 403));
      return result;
    })
    .catch(abortOrThrow);
}

/** Revokes a token. Revoking it again is a success that keeps the first time. */
export async function revokeServiceToken(
  orm: Orm,
  actor: Actor,
  accountId: string,
  tokenId: string,
): Promise<ServiceResult<{ token: ServiceTokenDto }>> {
  if (!canManageServiceAccounts(actor)) return refuse('forbidden', 403);
  if (!isUuid(accountId) || !isUuid(tokenId)) return refuse('not_found', 404);

  return orm
    .transaction(async (tx) => {
      const result = await revokeServiceTokenRow(tx, scopeOf(actor), accountId, tokenId);
      if (!result.ok) return result;
      if (!(await stillManager(tx, actor))) throw new Abort(refuse('forbidden', 403));
      return result;
    })
    .catch(abortOrThrow);
}

/** Deactivates an account: every token of it fails from then on. Repeating it keeps the first time. */
export async function deactivateServiceAccount(
  orm: Orm,
  actor: Actor,
  accountId: string,
): Promise<ServiceResult<{ account: ServiceAccountDto }>> {
  if (!canManageServiceAccounts(actor)) return refuse('forbidden', 403);
  if (!isUuid(accountId)) return refuse('not_found', 404);

  return orm.transaction(async (tx) => {
    const account = await lockAccount(tx, actor.workspaceId, accountId);
    if (!account) return refuse('not_found', 404);
    const now = await stillManager(tx, actor);
    if (!now) return refuse('forbidden', 403);

    if (!account.deactivatedAt) {
      await tx
        .update(member)
        .set({ deactivatedAt: sql`clock_timestamp()` })
        .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, accountId)));
      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: 'service_account.deactivated',
        targetType: 'service_account',
        targetId: accountId,
      });
    }
    const [updated] = await readServiceAccounts(tx, actor.workspaceId, {
      accountId,
      visible: (row) => canAssignTeamToServiceAccount(now, row),
    });
    if (!updated) throw new Error('service account vanished inside its own transaction');
    return succeed({ account: updated });
  });
}

/** Every service account of the workspace, deactivated ones included, with the teams the actor can see. */
export async function listServiceAccounts(
  orm: Orm,
  actor: Actor,
): Promise<ServiceResult<ServiceAccountDto[]>> {
  if (!canManageServiceAccounts(actor)) return refuse('forbidden', 403);
  return succeed(
    await readServiceAccounts(orm, actor.workspaceId, {
      visible: (row) => canAssignTeamToServiceAccount(actor, row),
    }),
  );
}

// A refusal found after a write inside the transaction must roll the write back: it travels as an exception.
class Abort extends Error {
  readonly result: ServiceResult<never>;
  constructor(result: ServiceResult<never>) {
    super('aborted');
    this.result = result;
  }
}

function abortOrThrow(error: unknown): ServiceResult<never> {
  if (error instanceof Abort) return error.result;
  throw error;
}
