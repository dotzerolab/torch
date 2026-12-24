// Who is calling: the session cookie turned into an Actor for one workspace. Every route that needs a user
// (sync shapes, mutations) asks this, never the cookie itself.
import { member } from '@torch/shared/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { type ActorResolver, loadClientActor } from '../permissions/load-actor.ts';
import { findSession, readSessionToken, TOUCH_INTERVAL_MS, touchSessions } from './sessions.ts';

/**
 * An actor resolver that also remembers, per request, when the session it slid now ends: `touchedExpiry` is
 * set only when `resolveActor` rewrote the session row for that very request object. The cookie refresh
 * middleware reads it after the handler ran.
 */
export type SessionResolver = ActorResolver & {
  touchedExpiry(req: Request): Date | undefined;
  /**
   * When the person behind this cookie signed in to this workspace: the `created_at` of its live session row, which
   * never moves (`last_seen_at` and the expiry slide with use, this does not). Null when there is no live session
   * for this cookie in this workspace, or its person is deactivated or is not a person. It reads and writes nothing
   * else; it decides nothing by itself (`resolveActor` does) and is only for rules that want a recent sign-in.
   */
  signedInAt(req: Request, workspaceId: string): Promise<Date | null>;
};

/** How recent a sign-in must be for the actions that move a whole workspace (connect, import, finish the move). */
export const RECENT_SIGN_IN_MS = 60 * 60 * 1000;

/**
 * Was this sign-in within `RECENT_SIGN_IN_MS` of `now`? A time a few seconds ahead (clocks of two machines) counts as
 * now; one more than the window ahead is not a sign-in that happened.
 */
export function isRecentSignIn(signedInAt: Date | null, now: Date): boolean {
  if (!signedInAt) return false;
  return Math.abs(now.getTime() - signedInAt.getTime()) <= RECENT_SIGN_IN_MS;
}

export const isSessionResolver = (resolver: ActorResolver): resolver is SessionResolver =>
  typeof (resolver as Partial<SessionResolver>).touchedExpiry === 'function';

export function createSessionActorResolver(deps: {
  orm: Orm;
  appUrl: string;
  now?: () => Date;
}): SessionResolver {
  const now = deps.now ?? (() => new Date());
  const touched = new WeakMap<Request, Date>();
  return {
    async resolveActor(req, workspaceId) {
      const token = readSessionToken(req, deps.appUrl);
      if (!token) return null;
      const at = now();
      const row = await findSession(deps.orm, token, workspaceId, at);
      if (!row) return null;
      // loadActor refuses a deactivated member, so a live session of one grants nothing.
      const actor = await loadClientActor(deps.orm, row.workspaceId, row.memberId, 'web');
      if (!actor) return null;
      // Most requests skip this: the row is only rewritten when it was last touched over an hour ago.
      if (at.getTime() - row.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
        const expiresAt = await touchSessions(deps.orm, token, at);
        if (expiresAt) touched.set(req, expiresAt);
      }
      return actor;
    },
    touchedExpiry: (req) => touched.get(req),
    async signedInAt(req, workspaceId) {
      const token = readSessionToken(req, deps.appUrl);
      if (!token) return null;
      const row = await findSession(deps.orm, token, workspaceId, now());
      if (!row) return null;
      // The same refusal as `resolveActor`: a deactivated member, or a row that is not a person, has no sign-in.
      const [owner] = await deps.orm
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.workspaceId, row.workspaceId),
            eq(member.id, row.memberId),
            eq(member.kind, 'person'),
            isNull(member.deactivatedAt),
          ),
        )
        .limit(1);
      return owner ? row.createdAt : null;
    },
  };
}
