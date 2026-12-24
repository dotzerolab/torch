import { member, session } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture, withTempDatabase } from '../test/fixtures.ts';
import { isRecentSignIn, RECENT_SIGN_IN_MS } from './resolver.ts';

const databaseUrl = process.env.DATABASE_URL;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const unique = () => crypto.randomUUID().slice(0, 8);
const withCookie = (cookie?: string) =>
  new Request('http://app.example.test/api/x', { headers: cookie ? { cookie } : {} });

describe('RECENT_SIGN_IN_MS and isRecentSignIn', () => {
  it('is one hour, and a sign-in older than that is not recent', () => {
    expect(RECENT_SIGN_IN_MS).toBe(60 * 60 * 1000);
    const now = new Date('2026-12-24T12:00:00Z');
    const ago = (ms: number) => new Date(now.getTime() - ms);
    expect(isRecentSignIn(ago(0), now)).toBe(true);
    expect(isRecentSignIn(ago(59 * MINUTE), now)).toBe(true);
    expect(isRecentSignIn(ago(HOUR), now)).toBe(true);
    expect(isRecentSignIn(ago(HOUR + 1), now)).toBe(false);
    expect(isRecentSignIn(ago(3 * 24 * HOUR), now)).toBe(false);
  });

  it('no sign-in is not a recent one, and a clock a little behind does not lock anybody out', () => {
    const now = new Date('2026-12-24T12:00:00Z');
    expect(isRecentSignIn(null, now)).toBe(false);
    expect(isRecentSignIn(new Date(now.getTime() + 5_000), now)).toBe(true);
    // A date far in the future is not a sign-in that happened.
    expect(isRecentSignIn(new Date(now.getTime() + 2 * HOUR), now)).toBe(false);
  });
});

describe.skipIf(!databaseUrl)('SessionResolver.signedInAt', () => {
  it('is the time of the sign-in, not of the last use', async () => {
    await withTempDatabase(async (db) => {
      const email = `admin-${unique()}@example.test`;
      const f = await createWorkspaceFixture(db.orm, { email: { admin: email } });
      const t = createAuthTestApp(db);
      const startedAt = t.clock.current.getTime();
      const { cookie } = await t.signIn(email);

      expect((await t.auth.signedInAt(withCookie(cookie), f.workspaceId))?.getTime()).toBe(
        startedAt,
      );

      // Three hours of use later the session was touched (last_seen_at moved), and the answer is still the sign-in.
      t.clock.current = new Date(startedAt + 3 * HOUR);
      expect(await t.auth.resolveActor(withCookie(cookie), f.workspaceId)).not.toBeNull();
      const [row] = await db.orm
        .select()
        .from(session)
        .where(
          and(eq(session.workspaceId, f.workspaceId), eq(session.memberId, f.members.admin.id)),
        );
      expect(row?.lastSeenAt.getTime()).toBe(startedAt + 3 * HOUR);
      expect((await t.auth.signedInAt(withCookie(cookie), f.workspaceId))?.getTime()).toBe(
        startedAt,
      );
    });
  });

  it('a second sign-in is the new time', async () => {
    await withTempDatabase(async (db) => {
      const email = `admin-${unique()}@example.test`;
      const f = await createWorkspaceFixture(db.orm, { email: { admin: email } });
      const t = createAuthTestApp(db);
      const startedAt = t.clock.current.getTime();
      await t.signIn(email);
      t.clock.current = new Date(startedAt + 5 * HOUR);
      const again = await t.signIn(email);

      expect((await t.auth.signedInAt(withCookie(again.cookie), f.workspaceId))?.getTime()).toBe(
        startedAt + 5 * HOUR,
      );
    });
  });

  it('null for a revoked session, an expired one, a deactivated person, no cookie and garbage', async () => {
    await withTempDatabase(async (db) => {
      const email = `admin-${unique()}@example.test`;
      const f = await createWorkspaceFixture(db.orm, { email: { admin: email } });
      const t = createAuthTestApp(db);
      const startedAt = t.clock.current.getTime();
      const { cookie } = await t.signIn(email);
      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId)).not.toBeNull();

      expect(await t.auth.signedInAt(withCookie(), f.workspaceId)).toBeNull();
      expect(await t.auth.signedInAt(withCookie('sid=garbage'), f.workspaceId)).toBeNull();

      t.clock.current = new Date(startedAt + 31 * 24 * HOUR);
      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId)).toBeNull();
      t.clock.current = new Date(startedAt);

      await db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, f.members.admin.id));
      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId)).toBeNull();
      await db.orm
        .update(member)
        .set({ deactivatedAt: null })
        .where(eq(member.id, f.members.admin.id));
      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId)).not.toBeNull();

      await db.orm.update(session).set({ revokedAt: new Date() });
      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId)).toBeNull();
    });
  });

  it('null for another workspace, even when the same cookie signs into a second one', async () => {
    await withTempDatabase(async (db) => {
      const email = `admin-${unique()}@example.test`;
      const f = await createWorkspaceFixture(db.orm, { email: { admin: email } });
      const other = await createWorkspaceFixture(db.orm);
      const t = createAuthTestApp(db);
      const { cookie } = await t.signIn(email);

      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId)).not.toBeNull();
      expect(await t.auth.signedInAt(withCookie(cookie), other.workspaceId)).toBeNull();
      expect(await t.auth.signedInAt(withCookie(cookie), 'not-a-uuid')).toBeNull();
      expect(await t.auth.signedInAt(withCookie(cookie), f.workspaceId.toUpperCase())).toBeNull();
    });
  });

  it('reading it does not slide the session or write anything', async () => {
    await withTempDatabase(async (db) => {
      const email = `admin-${unique()}@example.test`;
      const f = await createWorkspaceFixture(db.orm, { email: { admin: email } });
      const t = createAuthTestApp(db);
      const startedAt = t.clock.current.getTime();
      const { cookie } = await t.signIn(email);
      const before = await db.orm.select().from(session);

      t.clock.current = new Date(startedAt + 2 * HOUR);
      const request = withCookie(cookie);
      await t.auth.signedInAt(request, f.workspaceId);

      expect(await db.orm.select().from(session)).toEqual(before);
      expect(t.auth.touchedExpiry(request)).toBeUndefined();
    });
  });
});
