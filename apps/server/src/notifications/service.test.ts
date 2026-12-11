import {
  handoffRecipient,
  member,
  notification,
  notificationPreference,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment, deleteComment } from '../comments/service.ts';
import { releaseDue } from '../handoffs/release.ts';
import { at, cancelRow, clock, releaseRow, send } from '../handoffs/test-helpers.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { consumeWorkspace } from './consume.ts';
import { NOTIFICATION_KIND_IDS, NOTIFICATION_KINDS } from './kinds.ts';
import {
  archive,
  getPreferences,
  listNotifications,
  MAX_COUNT,
  markAllRead,
  markRead,
  setPreferences,
  unreadCount,
} from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[notifications/service.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

describe.skipIf(!databaseUrl)('notification service', () => {
  const getDb = useSharedDatabase();

  async function world(key: string) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, key);
    const target = await makeIssue(db, f, t.team.id, 'Original title');
    return { db, f, t, issue: target };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const as = (w: World, who: Who) => actorOf(w.db, w.f, who);
  const insert = async (
    w: World,
    who: Who,
    over: Partial<typeof notification.$inferInsert> = {},
  ) => {
    const [row] = await w.db.orm
      .insert(notification)
      .values({
        workspaceId: w.f.workspaceId,
        recipientId: w.f.members[who].id,
        kind: 'mention',
        actorId: w.f.members.owner.id,
        issueId: w.issue.id,
        dedupeKey: crypto.randomUUID(),
        ...over,
      })
      .returning();
    if (!row) throw new Error('insert returned no row');
    return row;
  };
  const list = async (w: World, who: Who, opts: Parameters<typeof listNotifications>[2] = {}) =>
    got(await listNotifications(w.db.orm, await as(w, who), opts)).value;
  const count = async (w: World, who: Who) =>
    got(await unreadCount(w.db.orm, await as(w, who))).value;

  describe('list and count', () => {
    it('lists the recipient rows newest first, with the actor and the issue resolved at read time', async () => {
      const w = await world('LST');
      const first = await insert(w, 'member', { dedupeKey: 'a' });
      const second = await insert(w, 'member', { dedupeKey: 'b', kind: 'assigned' });
      const page = await list(w, 'member');
      expect(page.notifications.map((n) => n.id)).toEqual([second.id, first.id]);
      expect(page.nextCursor).toBeNull();
      expect(page.notifications[1]).toMatchObject({
        kind: 'mention',
        readAt: null,
        actor: { id: w.f.members.owner.id, handle: w.f.members.owner.handle },
        issue: { id: w.issue.id, identifier: `LST-${w.issue.number}`, title: 'Original title' },
        handoff: null,
        comment: null,
      });
    });

    it('a rename of the issue shows in the next list', async () => {
      const w = await world('REN');
      await insert(w, 'member');
      expect((await list(w, 'member')).notifications[0]?.issue?.title).toBe('Original title');
      await updateIssue(w.db.orm, await as(w, 'owner'), w.issue.id, { title: 'Renamed title' });
      expect((await list(w, 'member')).notifications[0]?.issue?.title).toBe('Renamed title');
    });

    it("an owner and an admin see none of someone else's notifications", async () => {
      const w = await world('OWN');
      await insert(w, 'member');
      for (const who of ['owner', 'admin', 'guest'] as const) {
        expect((await list(w, who)).notifications).toEqual([]);
        expect(await count(w, who)).toBe(0);
      }
      expect(await count(w, 'member')).toBe(1);
    });

    it('a notification about an issue of a team the person has since left disappears from the list and the count, and returns if they rejoin', async () => {
      const w = await world('LFT');
      await w.db.orm.update(team).set({ private: true }).where(eq(team.id, w.t.team.id));
      await insert(w, 'member');
      expect(await count(w, 'member')).toBe(1);

      await w.db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, w.t.team.id), eq(teamMember.memberId, w.f.members.member.id)),
        );
      expect((await list(w, 'member')).notifications).toEqual([]);
      expect(await count(w, 'member')).toBe(0);

      await w.db.orm.insert(teamMember).values({
        workspaceId: w.f.workspaceId,
        teamId: w.t.team.id,
        memberId: w.f.members.member.id,
      });
      expect((await list(w, 'member')).notifications).toHaveLength(1);
      expect(await count(w, 'member')).toBe(1);
    });

    it('unreadCount equals the length of the unread list, and unreadOnly leaves the read ones out', async () => {
      const w = await world('CNT');
      const rows = [
        await insert(w, 'member'),
        await insert(w, 'member'),
        await insert(w, 'member'),
      ];
      await markRead(w.db.orm, await as(w, 'member'), [rows[0]?.id ?? '']);
      const unread = await list(w, 'member', { unreadOnly: true });
      expect(unread.notifications).toHaveLength(2);
      expect(await count(w, 'member')).toBe(unread.notifications.length);
      expect((await list(w, 'member')).notifications).toHaveLength(3);
    });

    it('stops counting at the cap, so the badge can show 999+', async () => {
      const w = await world('CAP');
      await w.db.orm.insert(notification).values(
        Array.from({ length: MAX_COUNT + 1 }, (_, i) => ({
          workspaceId: w.f.workspaceId,
          recipientId: w.f.members.member.id,
          kind: 'mention' as const,
          actorId: w.f.members.owner.id,
          issueId: w.issue.id,
          dedupeKey: `cap-${i}`,
        })),
      );
      expect(MAX_COUNT).toBe(1000);
      expect(await count(w, 'member')).toBe(MAX_COUNT);
      // the list is not capped: it pages through every row
      expect((await list(w, 'member', { unreadOnly: true, limit: 100 })).nextCursor).not.toBeNull();
    });

    it('pages with a cursor that never repeats or skips a row, and refuses a bad limit or cursor', async () => {
      const w = await world('PGE');
      const made = [];
      for (let i = 0; i < 7; i++) made.push(await insert(w, 'member'));
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = await list(w, 'member', { limit: 3, ...(cursor ? { cursor } : {}) });
        seen.push(...page.notifications.map((n) => n.id));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(made.map((row) => row.id).reverse());
      for (const bad of [0, 101, 1.5]) {
        expect(
          await listNotifications(w.db.orm, await as(w, 'member'), { limit: bad }),
        ).toMatchObject({
          ok: false,
          status: 400,
        });
      }
      expect(
        await listNotifications(w.db.orm, await as(w, 'member'), { cursor: 'not a cursor' }),
      ).toMatchObject({ ok: false, status: 400 });
    });

    it('a page that has hidden rows still fills up from the rows behind them', async () => {
      const w = await world('FIL');
      const hiddenTeam = await freshTeam(w.db, w.f, 'FLH');
      await w.db.orm.update(team).set({ private: true }).where(eq(team.id, hiddenTeam.team.id));
      await w.db.orm
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.teamId, hiddenTeam.team.id),
            eq(teamMember.memberId, w.f.members.member.id),
          ),
        );
      const hidden = await makeIssue(w.db, w.f, hiddenTeam.team.id, 'Hidden');
      const shown = [await insert(w, 'member'), await insert(w, 'member')];
      for (let i = 0; i < 5; i++) await insert(w, 'member', { issueId: hidden.id });
      const page = await list(w, 'member', { limit: 2 });
      expect(page.notifications.map((n) => n.id)).toEqual(shown.map((r) => r.id).reverse());
      expect(page.nextCursor).toBeNull();
    });
  });

  describe('handoff notifications', () => {
    it('shows the handoff number and title to a recipient of a released handoff', async () => {
      const w = await world('HND');
      const sent = await send(w, 'owner', ['member'], { title: 'Release notes' });
      await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId });
      await consumeWorkspace(w.db.orm, w.f.workspaceId, { log: () => {} });
      const page = await list(w, 'member');
      expect(page.notifications).toMatchObject([
        {
          kind: 'handoff_received',
          handoff: { id: sent.id, number: 1, title: 'Release notes' },
          issue: null,
        },
      ]);
    });

    it('a handoff notification for a canceled handoff disappears, from the list and the count', async () => {
      const w = await world('CNL');
      const sent = await send(w, 'owner', ['member']);
      await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId });
      await consumeWorkspace(w.db.orm, w.f.workspaceId, { log: () => {} });
      expect(await count(w, 'member')).toBe(1);
      await cancelRow(w, sent.id);
      expect((await list(w, 'member')).notifications).toEqual([]);
      expect(await count(w, 'member')).toBe(0);
    });

    it('a handoff notification the reader cannot read is out of the list and out of the count, whatever the issue rule says', async () => {
      const w = await world('NRD');
      const sent = await send(w, 'owner', ['member']);
      await releaseRow(w, sent.id);
      // A row for a person who is not a party: no issue, so the issue rule alone would show it.
      await insert(w, 'admin', { kind: 'handoff_received', issueId: null, handoffId: sent.id });
      // And one for a recipient whose row was removed.
      await insert(w, 'member', { kind: 'handoff_received', issueId: null, handoffId: sent.id });
      await w.db.orm
        .delete(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, sent.id),
            eq(handoffRecipient.memberId, w.f.members.member.id),
          ),
        );
      for (const who of ['admin', 'member'] as const) {
        expect((await list(w, who)).notifications).toEqual([]);
        expect(await count(w, who)).toBe(0);
      }
    });

    it('the sender keeps reading a handoff_done even after the handoff was canceled', async () => {
      const w = await world('SND');
      const sent = await send(w, 'owner', ['member']);
      await releaseRow(w, sent.id);
      await insert(w, 'owner', {
        kind: 'handoff_done',
        issueId: null,
        handoffId: sent.id,
        actorId: w.f.members.member.id,
      });
      await cancelRow(w, sent.id);
      expect((await list(w, 'owner')).notifications).toHaveLength(1);
    });

    it('an unreleased handoff gives its recipient nothing to read', async () => {
      const w = await world('UNR');
      const sent = await send(w, 'owner', ['member']);
      await insert(w, 'member', { kind: 'handoff_received', issueId: null, handoffId: sent.id });
      expect((await list(w, 'member')).notifications).toEqual([]);
    });
  });

  describe('what a row shows', () => {
    it('shows the issue and no comment when the comment was deleted or is missing, without an error', async () => {
      const w = await world('CMT');
      const made = got(
        await createComment(w.db.orm, await as(w, 'owner'), w.issue.id, { body: 'a remark' }),
      );
      const withComment = await insert(w, 'member', { commentId: made.value.id });
      const missing = await insert(w, 'member', { commentId: crypto.randomUUID() });
      const byId = async () =>
        new Map((await list(w, 'member')).notifications.map((n) => [n.id, n]));
      expect((await byId()).get(withComment.id)?.comment).toEqual({ id: made.value.id });

      got(await deleteComment(w.db.orm, await as(w, 'owner'), made.value.id));
      const after = await byId();
      for (const id of [withComment.id, missing.id]) {
        expect(after.get(id)).toMatchObject({ comment: null, issue: { id: w.issue.id } });
      }
    });

    it('names the state of a subscribed_state row at read time', async () => {
      const w = await world('STA');
      await insert(w, 'member', {
        kind: 'subscribed_state',
        data: { stateId: w.t.stateId('started') },
      });
      const [row] = (await list(w, 'member')).notifications;
      expect(row?.state?.id).toBe(w.t.stateId('started'));
      expect(typeof row?.state?.name).toBe('string');
    });

    it('hides the name of an actor a guest cannot see, and shows it to everyone else', async () => {
      const w = await world('ACT');
      const stranger = await addMember(w.db.orm, w.f.workspaceId, 'member');
      await w.db.orm
        .insert(teamMember)
        .values({
          workspaceId: w.f.workspaceId,
          teamId: w.t.team.id,
          memberId: w.f.members.guest.id,
        })
        .onConflictDoNothing();
      // The stranger shares no team with the guest, who sees only people of their own teams.
      await w.db.orm.delete(teamMember).where(eq(teamMember.memberId, stranger.id));
      await insert(w, 'guest', { actorId: stranger.id });
      await insert(w, 'member', { actorId: stranger.id });
      expect((await list(w, 'guest')).notifications[0]?.actor).toBeNull();
      expect((await list(w, 'member')).notifications[0]?.actor?.id).toBe(stranger.id);
    });

    it('answers the actor as null for a notification with none', async () => {
      const w = await world('NUL');
      await insert(w, 'member', { actorId: null });
      expect((await list(w, 'member')).notifications[0]?.actor).toBeNull();
    });
  });

  describe('read, archive and preferences', () => {
    it('ids of another member are ignored on mark read and the other row stays unread', async () => {
      const w = await world('IGN');
      const mine = await insert(w, 'member');
      const theirs = await insert(w, 'admin');
      const result = got(
        await markRead(w.db.orm, await as(w, 'member'), [mine.id, theirs.id, crypto.randomUUID()]),
      );
      expect(result.value).toEqual({ updated: 1 });
      const rows = await w.db.orm.select().from(notification);
      const readAt = (id: string) => rows.find((row) => row.id === id)?.readAt;
      expect(readAt(mine.id)).not.toBeNull();
      expect(readAt(theirs.id)).toBeNull();
      // Archiving another member's row is the same quiet nothing.
      const archived = got(await archive(w.db.orm, await as(w, 'member'), [theirs.id]));
      expect(archived.value).toEqual({ updated: 0 });
      expect(
        (await w.db.orm.select().from(notification).where(eq(notification.id, theirs.id)))[0]
          ?.archivedAt,
      ).toBeNull();
    });

    it('mark read keeps the first read time, and mark all read touches only my rows', async () => {
      const w = await world('MAR');
      const a = await insert(w, 'member');
      await insert(w, 'member');
      await insert(w, 'admin');
      const me = await as(w, 'member');
      got(await markRead(w.db.orm, me, [a.id]));
      const first = (await w.db.orm.select().from(notification).where(eq(notification.id, a.id)))[0]
        ?.readAt;
      expect(got(await markRead(w.db.orm, me, [a.id])).value).toEqual({ updated: 0 });
      expect(
        (await w.db.orm.select().from(notification).where(eq(notification.id, a.id)))[0]?.readAt,
      ).toEqual(first);
      expect(got(await markAllRead(w.db.orm, me)).value).toEqual({ updated: 1 });
      expect(await count(w, 'member')).toBe(0);
      expect(await count(w, 'admin')).toBe(1);
    });

    it('archive removes the row from the list and the count and marks it read', async () => {
      const w = await world('ARC');
      const row = await insert(w, 'member');
      got(await archive(w.db.orm, await as(w, 'member'), [row.id]));
      expect((await list(w, 'member')).notifications).toEqual([]);
      expect(await count(w, 'member')).toBe(0);
      const [stored] = await w.db.orm
        .select()
        .from(notification)
        .where(eq(notification.id, row.id));
      expect(stored?.archivedAt).not.toBeNull();
      expect(stored?.readAt).not.toBeNull();
    });

    it('preference defaults match the table and a stored row overrides', async () => {
      const w = await world('PRF');
      const me = await as(w, 'member');
      const defaults = got(await getPreferences(w.db.orm, me)).value;
      expect(defaults.map((p) => p.kind)).toEqual([...NOTIFICATION_KIND_IDS]);
      for (const p of defaults) {
        expect({ inApp: p.inApp, email: p.email }).toEqual(NOTIFICATION_KINDS[p.kind].defaults);
      }
      const after = got(
        await setPreferences(w.db.orm, me, [{ kind: 'mention', inApp: true, email: false }]),
      ).value;
      expect(after.find((p) => p.kind === 'mention')).toEqual({
        kind: 'mention',
        inApp: true,
        email: false,
      });
      expect(after.find((p) => p.kind === 'assigned')).toMatchObject(
        NOTIFICATION_KINDS.assigned.defaults,
      );
      const rows = await w.db.orm
        .select()
        .from(notificationPreference)
        .where(eq(notificationPreference.memberId, w.f.members.member.id));
      expect(rows).toHaveLength(1);
      // Saving again replaces the row, never adds one; another person's preferences are untouched.
      got(await setPreferences(w.db.orm, me, [{ kind: 'mention', inApp: false, email: true }]));
      expect(
        (
          await w.db.orm
            .select()
            .from(notificationPreference)
            .where(eq(notificationPreference.memberId, w.f.members.member.id))
        )[0],
      ).toMatchObject({ inApp: false, email: true });
      expect(
        got(await getPreferences(w.db.orm, await as(w, 'admin'))).value.find(
          (p) => p.kind === 'mention',
        ),
      ).toMatchObject({ inApp: true, email: true });
    });

    it('refuses an unknown kind or a repeated one and changes nothing', async () => {
      const w = await world('BAD');
      const me = await as(w, 'member');
      expect(
        await setPreferences(w.db.orm, me, [
          { kind: 'mention', inApp: false, email: false },
          { kind: 'nonsense', inApp: true, email: true },
        ]),
      ).toMatchObject({ ok: false, status: 400, code: 'invalid_input' });
      expect(
        await setPreferences(w.db.orm, me, [
          { kind: 'mention', inApp: false, email: false },
          { kind: 'mention', inApp: true, email: true },
        ]),
      ).toMatchObject({ ok: false, status: 400 });
      expect(
        await w.db.orm
          .select()
          .from(notificationPreference)
          .where(eq(notificationPreference.memberId, w.f.members.member.id)),
      ).toEqual([]);
    });

    it('a kind switched off in the app leaves the list and the count, and returns when it is switched on', async () => {
      const w = await world('OFF');
      await insert(w, 'member', { kind: 'subscribed_state' });
      await insert(w, 'member', { kind: 'mention' });
      const me = await as(w, 'member');
      got(
        await setPreferences(w.db.orm, me, [
          { kind: 'subscribed_state', inApp: false, email: false },
        ]),
      );
      expect((await list(w, 'member')).notifications.map((n) => n.kind)).toEqual(['mention']);
      expect(await count(w, 'member')).toBe(1);
      got(
        await setPreferences(w.db.orm, me, [
          { kind: 'subscribed_state', inApp: true, email: false },
        ]),
      );
      expect(await count(w, 'member')).toBe(2);
    });

    it('a deactivated member is refused with 401', async () => {
      const w = await world('DEA');
      const me = await as(w, 'member');
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, w.f.members.member.id));
      expect(await listNotifications(w.db.orm, me)).toMatchObject({ ok: false, status: 401 });
      expect(await unreadCount(w.db.orm, me)).toMatchObject({ ok: false, status: 401 });
    });
  });
});
