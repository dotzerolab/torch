// Member administration: list, role change, deactivation and the caller's own profile (spec §6). Each function
// decides through the shared permission module, writes in ONE transaction together with its audit row and returns
// the Postgres transaction id for the client's `awaitTxId`. REST, MCP and the assistant call these functions; the
// HTTP routes (routes.ts) are thin wrappers.
//
// Locks: every change that can alter the number of active owners first locks the workspace row, then the member
// row, always in that order. The owner count is read under that lock, so two owners demoting or deactivating each
// other at the same time are serialised and the second one is refused (`last_owner`).
//
// Lock mode: `no key update`, never `update`. `for update` conflicts with the `for key share` lock that every
// foreign-key check takes on the referenced row (an audit row references the workspace and the actor, a team_member or
// session row references the member), so a plain `for update` here deadlocks with another admin action that is half
// way through its inserts. `no key update` still conflicts with itself and with `for share`, which is all the
// serialising needs, because no key column of a workspace or a member ever changes.
import {
  type MemberLocale,
  type MemberRole,
  mcpGrant,
  member,
  memberToken,
  oauthCode,
  session,
  workspace,
} from '@torch/shared/db/schema';
import {
  memberRoleInput,
  type ProfileUpdateInput,
  profileUpdateInput,
} from '@torch/shared/mutations/admin';
import {
  type Actor,
  canChangeMemberRole,
  canDeactivateMember,
  canManageMembers,
  wouldLeaveNoOwner,
} from '@torch/shared/permissions';
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { recordAudit } from '../audit/log.ts';
import type { Orm, Tx } from '../db.ts';
import { currentTxid } from '../mutations/txid.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { AccessNotifier } from '../sync/access-bus.ts';
import { isUniqueViolation } from '../util/pg-error.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';

export type MemberListItem = {
  id: string;
  name: string;
  handle: string;
  role: MemberRole;
  email: string;
  locale: MemberLocale;
  deactivatedAt: string | null;
  createdAt: string;
  /**
   * The person was brought in from another tool (their row carries that tool's reference) and has never signed in here:
   * their row waits for an invite, so the table says "not joined yet" and not "deactivated".
   */
  imported: boolean;
};

type Target = { id: string; workspaceId: string; role: MemberRole; deactivatedAt: Date | null };

async function lockWorkspace(tx: Tx, workspaceId: string): Promise<void> {
  await tx
    .select({ id: workspace.id })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .for('no key update');
}

/** The row of a person of this workspace, locked; null for an id that is not one (a service account included). */
async function lockTarget(tx: Tx, workspaceId: string, memberId: string): Promise<Target | null> {
  const [row] = await tx
    .select({
      id: member.id,
      workspaceId: member.workspaceId,
      role: member.role,
      deactivatedAt: member.deactivatedAt,
    })
    .from(member)
    // A person only: a service account is administered through its own functions, and its row is never locked here.
    .where(
      and(eq(member.workspaceId, workspaceId), eq(member.id, memberId), eq(member.kind, 'person')),
    )
    .for('no key update');
  return row ?? null;
}

/**
 * Would this change leave the workspace without an active owner? Counts under the workspace lock the caller holds.
 * Only an active owner matters: a deactivated one is not counted, so changing them cannot remove the last one.
 */
async function leavesNoOwner(
  tx: Tx,
  target: Target,
  change: { kind: 'role'; role: MemberRole } | { kind: 'deactivate' },
): Promise<boolean> {
  if (target.role !== 'owner' || target.deactivatedAt !== null) return false;
  const [owners] = await tx
    .select({ owners: count() })
    .from(member)
    .where(
      and(
        eq(member.workspaceId, target.workspaceId),
        eq(member.role, 'owner'),
        isNull(member.deactivatedAt),
      ),
    );
  return wouldLeaveNoOwner(owners?.owners ?? 0, target, change);
}

/** False when the actor lost their role or their access since the request resolved them. */
async function actorStillCurrent(tx: Tx, actor: Actor): Promise<boolean> {
  const now = await currentActor(tx, actor);
  return now !== null && now.role === actor.role;
}

/** Every person of the workspace with their email, deactivated ones included: owners and admins only. Service accounts have their own list. */
export async function listMembers(
  orm: Orm,
  actor: Actor,
): Promise<ServiceResult<MemberListItem[]>> {
  if (!canManageMembers(actor)) return refuse('forbidden', 403);

  const rows = await orm
    .select({
      id: member.id,
      name: member.name,
      handle: member.handle,
      role: member.role,
      email: member.email,
      locale: member.locale,
      deactivatedAt: member.deactivatedAt,
      createdAt: member.createdAt,
      // Names are written out in full: inside the subquery a bare `id` would be the reference's own.
      imported: sql<boolean>`member.activated_at is null and exists (
        select 1 from external_ref r
        where r.workspace_id = member.workspace_id
          and r.subject_type = 'member'
          and r.subject_id = member.id
          and r.source = 'linear')`,
    })
    .from(member)
    .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.kind, 'person')))
    .orderBy(asc(member.createdAt), asc(member.id));

  return succeed(
    rows.map((row) => ({
      ...row,
      deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
  );
}

/**
 * Changes another member's role. Refusal order: not a manager 403, unknown id 404, role rules 403 (the permission
 * module: an admin can neither grant nor take away admin or owner, nobody changes themselves), last owner 409,
 * then whether the actor is still who the request said (403).
 */
export async function changeMemberRole(
  orm: Orm,
  actor: Actor,
  memberId: string,
  role: MemberRole,
  accessBus?: AccessNotifier,
): Promise<ServiceResult<{ txid: number }>> {
  // The type says "validated", the function does not rely on it.
  const parsed = memberRoleInput.safeParse({ role });
  if (!parsed.success) return refuse('invalid_input', 400);
  if (!canManageMembers(actor)) return refuse('forbidden', 403);
  if (!isUuid(memberId)) return refuse('not_found', 404);
  const newRole = parsed.data.role;

  let changed = false;
  const result = await orm.transaction(async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const target = await lockTarget(tx, actor.workspaceId, memberId);
    if (!target) return refuse('not_found', 404);
    if (!canChangeMemberRole(actor, target, newRole)) return refuse('forbidden', 403);
    if (await leavesNoOwner(tx, target, { kind: 'role', role: newRole })) {
      return refuse('last_owner', 409);
    }
    if (!(await actorStillCurrent(tx, actor))) return refuse('forbidden', 403);

    if (target.role !== newRole) {
      await tx
        .update(member)
        .set({ role: newRole })
        .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, target.id)));
      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: 'member.role_changed',
        targetType: 'member',
        targetId: target.id,
        metadata: { from: target.role, to: newRole },
      });
      changed = true;
    }
    return succeed({ txid: await currentTxid(tx) });
  });
  // After the commit: the role decides which teams and people the shapes of this member may hold.
  if (result.ok && changed) accessBus?.accessChanged(actor.workspaceId, [memberId]);
  return result;
}

/**
 * Deactivates or reactivates a member. Deactivation sets `deactivated_at` and revokes the member's sessions of this
 * workspace in the same transaction, so their next request is 401. Repeating the current state is a 200 no-op.
 */
export async function setMemberActive(
  orm: Orm,
  actor: Actor,
  memberId: string,
  active: boolean,
  accessBus?: AccessNotifier,
): Promise<ServiceResult<{ txid: number }>> {
  if (!canManageMembers(actor)) return refuse('forbidden', 403);
  if (!isUuid(memberId)) return refuse('not_found', 404);

  let changed = false;
  const result = await orm.transaction(async (tx) => {
    await lockWorkspace(tx, actor.workspaceId);
    const target = await lockTarget(tx, actor.workspaceId, memberId);
    if (!target) return refuse('not_found', 404);
    if (!canDeactivateMember(actor, target)) return refuse('forbidden', 403);
    if (!active && (await leavesNoOwner(tx, target, { kind: 'deactivate' }))) {
      return refuse('last_owner', 409);
    }
    if (!(await actorStillCurrent(tx, actor))) return refuse('forbidden', 403);

    const alreadyDone = active ? target.deactivatedAt === null : target.deactivatedAt !== null;
    if (!alreadyDone) {
      await tx
        .update(member)
        .set({ deactivatedAt: active ? null : sql`clock_timestamp()` })
        .where(and(eq(member.workspaceId, actor.workspaceId), eq(member.id, target.id)));
      // What a deactivation ended, so the audit entry can say it. A reactivation ends nothing.
      let ended = { tokens: 0, grants: 0 };
      if (!active) {
        await tx
          .update(session)
          .set({ revokedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(session.workspaceId, actor.workspaceId),
              eq(session.memberId, target.id),
              isNull(session.revokedAt),
            ),
          );
        ended = await revokeMcpAccess(tx, actor.workspaceId, target.id);
      }
      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: active ? 'member.reactivated' : 'member.deactivated',
        targetType: 'member',
        targetId: target.id,
        metadata: active ? { role: target.role } : { role: target.role, ...ended },
      });
      changed = true;
    }
    return succeed({ txid: await currentTxid(tx) });
  });
  // After the commit: a deactivated member's open requests end (their sessions are revoked, the next one is 401).
  if (result.ok && changed) accessBus?.accessChanged(actor.workspaceId, [memberId]);
  return result;
}

/**
 * Ends every live token and connection of a member that is being deactivated, in the deactivation's transaction (the
 * member row is locked there, and `createPersonalToken` locks it too, so a token made at the same time is either
 * revoked here or refused there). Like sessions, they are revoked and not merely hidden by the deactivated flag, so a
 * reactivation or an accepted invitation never brings one back. Returns how many of each it ended.
 */
async function revokeMcpAccess(
  tx: Tx,
  workspaceId: string,
  memberId: string,
): Promise<{ tokens: number; grants: number }> {
  const live = <T extends { revokedAt: AnyPgColumn; expiresAt: AnyPgColumn }>(table: T) =>
    sql`${table.revokedAt} is null and ${table.expiresAt} > clock_timestamp()`;
  const tokens = await tx
    .update(memberToken)
    .set({ revokedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(memberToken.workspaceId, workspaceId),
        eq(memberToken.memberId, memberId),
        live(memberToken),
      ),
    )
    .returning({ id: memberToken.id });
  const grants = await tx
    .update(mcpGrant)
    .set({ revokedAt: sql`clock_timestamp()` })
    .where(
      and(eq(mcpGrant.workspaceId, workspaceId), eq(mcpGrant.memberId, memberId), live(mcpGrant)),
    )
    .returning({ id: mcpGrant.id });
  // A code the person allowed a moment ago is spent too: it must not become exchangeable again if they come back
  // within its minute. The token endpoint also looks at the person when a code is exchanged; this closes the gap.
  await tx
    .update(oauthCode)
    .set({ usedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(oauthCode.workspaceId, workspaceId),
        eq(oauthCode.memberId, memberId),
        isNull(oauthCode.usedAt),
      ),
    );
  return { tokens: tokens.length, grants: grants.length };
}

/** The caller edits their own name, handle, language or time zone. Nothing else about a member is a profile field. */
export async function updateOwnProfile(
  orm: Orm,
  actor: Actor,
  input: ProfileUpdateInput,
): Promise<ServiceResult<{ txid: number }>> {
  const parsed = profileUpdateInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400);
  const { name, handle, locale, timezone } = parsed.data;
  const fields = Object.entries({ handle, locale, name, timezone })
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key)
    .join(',');

  try {
    return await orm.transaction(async (tx) => {
      const [updated] = await tx
        .update(member)
        .set({ name, handle, locale, timezone })
        .where(
          and(
            eq(member.workspaceId, actor.workspaceId),
            eq(member.id, actor.memberId),
            isNull(member.deactivatedAt),
          ),
        )
        .returning({ id: member.id });
      // A deactivated member cannot edit anything; the session layer already refuses them, this is the backstop.
      if (!updated) return refuse('forbidden', 403);

      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: 'member.profile_updated',
        targetType: 'member',
        targetId: actor.memberId,
        metadata: { fields },
      });
      return succeed({ txid: await currentTxid(tx) });
    });
  } catch (error) {
    if (isUniqueViolation(error, 'member_workspace_handle_unique')) {
      return refuse('handle_taken', 409);
    }
    throw error;
  }
}
