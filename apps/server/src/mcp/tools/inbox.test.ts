import { encodeCursor } from '@torch/mcp';
import { handoffRecipient, notification } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { listNotifications } from '../../notifications/service.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { asObject, type HandoffWorld, handoffWorld } from '../../test/mcp-handoff-world.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[mcp/tools/inbox.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

// biome-ignore lint/suspicious/noExplicitAny: a test reads fields of an answer it has just checked
type Item = Record<string, any>;

describe.skipIf(!databaseUrl)('inbox_list', () => {
  const getDb = useSharedDatabase();
  const worlds: HandoffWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });
  async function world() {
    const w = await handoffWorld(getDb());
    worlds.push(w);
    return w;
  }

  /** `count` more notifications for a person, one a second apart (so the order is the order of making). */
  async function more(
    w: HandoffWorld,
    who: Who,
    count: number,
    over: Partial<typeof notification.$inferInsert> = {},
  ) {
    const ids: string[] = [];
    const base = Date.now() - 60_000;
    for (let n = 0; n < count; n++) {
      const [row] = await w.db.orm
        .insert(notification)
        .values({
          workspaceId: w.f.workspaceId,
          recipientId: w.f.members[who].id,
          kind: 'assigned',
          actorId: w.f.members.owner.id,
          issueId: w.seeded.issues.public.id,
          dedupeKey: crypto.randomUUID(),
          createdAt: new Date(base + n * 1000),
          ...over,
        })
        .returning({ id: notification.id });
      if (!row) throw new Error('setup');
      ids.push(row.id);
    }
    return ids;
  }

  it('returns only the notifications of the caller, and pages', async () => {
    const w = await world();
    const made = await more(w, 'member', 5);
    await more(w, 'admin', 3);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = asObject(
        await w.call('member', 'inbox_list', { limit: 2, ...(cursor ? { cursor } : {}) }),
      );
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((n: Item) => n.id));
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
    // Newest first: the one the world made a moment ago, then the five made here (the world's read one is left out).
    expect(seen).toEqual([w.seeded.notifications.member, ...[...made].reverse()]);
    expect(new Set(seen).size).toBe(seen.length);
    for (const other of ['admin', 'owner', 'guest'] as const) {
      const theirs = asObject(await w.call(other, 'inbox_list', { limit: 100 })).items.map(
        (n: Item) => n.id,
      );
      expect(
        theirs.filter((id: string) => seen.includes(id)),
        other,
      ).toEqual([]);
    }
  });

  it('answers what listNotifications gives the person, nothing joined on top', async () => {
    const w = await world();
    await more(w, 'member', 4);
    await w.db.orm
      .update(notification)
      .set({ readAt: new Date() })
      .where(eq(notification.id, w.seeded.notifications.member));
    for (const unreadOnly of [true, false]) {
      const app = await listNotifications(w.db.orm, await actorOf(w.db, w.f, 'member', 'mcp'), {
        unreadOnly,
        limit: 100,
      });
      if (!app.ok) throw new Error('setup');
      const tool = asObject(await w.call('member', 'inbox_list', { unreadOnly, limit: 100 }));
      expect(tool.items.map((n: Item) => [n.id, n.kind, n.createdAt, n.readAt])).toEqual(
        app.value.notifications.map((n) => [n.id, n.kind, n.createdAt, n.readAt]),
      );
      expect(tool.items.map((n: Item) => n.issue?.ref)).toEqual(
        app.value.notifications.map((n) => n.issue?.identifier),
      );
      expect(tool.items.map((n: Item) => n.title)).toEqual(
        app.value.notifications.map((n) => n.issue?.title ?? n.handoff?.title ?? null),
      );
      expect(tool.nextCursor).toBe(null);
    }
    const all = asObject(await w.call('member', 'inbox_list', { unreadOnly: false, limit: 100 }));
    expect(all.items).toHaveLength(6);
    expect(
      all.items.some((n: Item) => n.id === w.seeded.notifications.memberRead && n.readAt !== null),
    ).toBe(true);
  });

  it('shows the unread ones unless told otherwise, and never marks anything as read', async () => {
    const w = await world();
    const rows = () =>
      w.db.orm
        .select({ id: notification.id, readAt: notification.readAt })
        .from(notification)
        .where(eq(notification.workspaceId, w.f.workspaceId));
    const before = await rows();
    const unread = asObject(await w.call('member', 'inbox_list', {}));
    expect(unread.items.map((n: Item) => n.id)).toEqual([w.seeded.notifications.member]);
    expect(unread.items[0].readAt).toBeNull();
    await w.call('member', 'inbox_list', { unreadOnly: false });
    await w.call('member', 'inbox_list', { unreadOnly: true, limit: 1 });
    const after = await rows();
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      before.sort((a, b) => a.id.localeCompare(b.id)),
    );
    // And the tool is not one that changes anything: it takes no write scope and makes no write.
    expect(after.filter((n) => n.readAt !== null)).toHaveLength(1);
  });

  it('refuses a cursor that is not ours as invalid input', async () => {
    const w = await world();
    const id = '6f1c2f56-3a53-4c6b-9a07-5d3b6a6b0e11';
    for (const cursor of [
      'not a cursor',
      '%%%',
      encodeCursor('text'),
      encodeCursor({ u: '2026-02-30T10:00:00.000000Z', i: id }),
      encodeCursor({ u: '2026-12-24T24:00:00.000000Z', i: id }),
      encodeCursor({ u: '2026-12-24T10:00:00.000000Z', i: 'x' }),
      Buffer.from(`2026-02-30T10:00:00.000000Z|${id}`).toString('base64url'),
    ]) {
      const answer = await w.call('member', 'inbox_list', { cursor });
      expect(answer, cursor).toMatchObject({ isError: true, data: { error: 'invalid_input' } });
    }
  });

  it('never shows a notification of a handoff the caller is no longer party to', async () => {
    const w = await world();
    // The world's own handoff (member to admin) was canceled by the test world: a fresh one, sent and released.
    const sent = asObject(
      await w.call('member', 'handoff_send', {
        to: [w.f.members.admin.id],
        title: 'Release notes',
        body: 'Text only the two of them read.',
        message: 'two minutes',
      }),
    );
    await w.release();
    const handoffId = sent.handoff.id as string;
    await more(w, 'admin', 1, { kind: 'handoff_received', issueId: null, handoffId });
    // And one for somebody who was never a party: no issue, so the issue rule alone would show it.
    await more(w, 'guest', 1, { kind: 'handoff_received', issueId: null, handoffId });

    const mine = asObject(await w.call('admin', 'inbox_list', { limit: 100 }));
    expect(mine.items.filter((n: Item) => n.handoff)).toHaveLength(1);
    const item = mine.items.find((n: Item) => n.handoff);
    expect(item).toMatchObject({ kind: 'handoff_received', title: 'Release notes' });
    expect(item.handoff.ref).toMatch(/^H-\d+$/);
    expect(item.issue).toBeUndefined();
    expect(
      asObject(await w.call('guest', 'inbox_list', { limit: 100 })).items.some(
        (n: Item) => n.handoff,
      ),
    ).toBe(false);

    // The recipient's row goes: the notification goes with it, and so does its title.
    await w.db.orm
      .delete(handoffRecipient)
      .where(
        and(
          eq(handoffRecipient.handoffId, handoffId),
          eq(handoffRecipient.memberId, w.f.members.admin.id),
        ),
      );
    const after = await w.call('admin', 'inbox_list', { limit: 100, unreadOnly: false });
    expect(after.isError).toBe(false);
    expect(asObject(after).items.some((n: Item) => n.handoff)).toBe(false);
    expect(JSON.stringify(after.data)).not.toContain('Release notes');
  });

  it('is open to a guest, and a guest sees nothing of an issue of a team they are not in', async () => {
    const w = await world();
    await more(w, 'guest', 1, { issueId: w.seeded.issues.private.id });
    const answer = asObject(await w.call('guest', 'inbox_list', { limit: 100 }));
    const ids = answer.items.map((n: Item) => n.id);
    expect(ids).toContain(w.seeded.notifications.guest);
    expect(JSON.stringify(answer)).not.toContain(w.seeded.issues.private.title);
    expect(answer.items).toHaveLength(1);
  });
});
