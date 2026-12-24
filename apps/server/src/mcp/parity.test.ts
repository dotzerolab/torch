// The twelve operations of the handoff surface (spec §7), each once more through the tool server: the titles are the
// names of the operations, as in `handoffs/parity-*.test.ts`, and each test asserts what its service-level twin
// asserts, through a connected client. The last group is about the limits that must hold across the doors: the same
// person, the same handoff, a tool and the web app's own API.
import { event, handoff, handoffRecipient } from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { useSharedDatabase } from '../test/shared-database.ts';
import {
  asObject,
  type HandoffWorld,
  handoffWorld,
  type ToolAnswer,
} from './tools/handoffs-world.ts';

type Who = Parameters<HandoffWorld['call']>[0];

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[mcp/parity.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

const T0 = new Date('2026-12-01T10:00:00.000Z');
type Recipient = {
  member: { id: string };
  status: string | null;
  nudgeCount: number | null;
  closedBySender: boolean | null;
};
type Page = {
  items: { ref: string; id: string; myStatus: string | null; recipients: Recipient[] }[];
};

describe.skipIf(!databaseUrl)('handoff operations through the tool server', () => {
  const getDb = useSharedDatabase();
  const worlds: HandoffWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });
  async function world(at: Date = T0) {
    const w = await handoffWorld(getDb(), { at });
    worlds.push(w);
    return w;
  }
  const id = (w: HandoffWorld, who: Who) => w.f.members[who].id;

  /** Sends as `from` to `to`, lets the window close and publishes. Returns what send answered. */
  async function published(
    w: HandoffWorld,
    from: Who,
    to: Who[],
    over: Record<string, unknown> = {},
  ) {
    const answer = await w.call(from, 'handoff_send', {
      to: to.map((who) => id(w, who)),
      title: 'Please review the release notes',
      body: 'The **draft** is in the shared folder.',
      ...over,
    });
    expect(answer.isError, JSON.stringify(answer.data)).toBe(false);
    await w.release();
    return asObject(answer).handoff as { ref: string; id: string };
  }
  const ok = (answer: ToolAnswer) => {
    expect(answer.isError, JSON.stringify(answer.data)).toBe(false);
    return asObject(answer);
  };

  it('handoff_send: send to several people with Markdown text, a message, a project and reply_to', async () => {
    const w = await world();
    const first = await published(w, 'member', ['owner'], { title: 'First' });
    const body = '# Heading\n\n- item **one**\n- item two\n\n`code`';

    const sent = ok(
      await w.call('owner', 'handoff_send', {
        to: [id(w, 'member'), id(w, 'admin')],
        title: 'Notes for the release',
        body,
        message: 'Please read before Friday',
        project: 'release-2.4',
        replyTo: first.ref,
      }),
    ).handoff;

    // Held: neither recipient has it yet.
    for (const who of ['member', 'admin'] as const) {
      const inbox = ok(await w.call(who, 'handoff_inbox')) as Page;
      expect(inbox.items.map((i) => i.id)).not.toContain(sent.id);
    }
    await w.release();
    for (const who of ['member', 'admin'] as const) {
      const got = ok(await w.call(who, 'handoff_get', { handoff: sent.ref }));
      expect(got.handoff).toMatchObject({
        title: 'Notes for the release',
        body,
        message: 'Please read before Friday',
        project: 'release-2.4',
      });
      // The parent is shown to the people who are party to it, and to nobody else.
      expect(got.handoff.replyTo).toBe(who === 'member' ? first.id : null);
      expect(got.handoff.recipients.map((r: Recipient) => r.member.id).sort()).toEqual(
        [id(w, 'member'), id(w, 'admin')].sort(),
      );
    }
  });

  it('handoff_inbox: open handoffs, optionally all', async () => {
    const w = await world();
    const open = await published(w, 'owner', ['member'], { title: 'Open' });
    w.advance(5);
    const done = await published(w, 'admin', ['member'], { title: 'Done' });
    ok(await w.call('member', 'handoff_set_status', { handoff: done.ref, status: 'done' }));

    const only = ok(await w.call('member', 'handoff_inbox')) as Page;
    expect(only.items.map((i) => i.id)).toEqual([open.id]);
    const all = ok(await w.call('member', 'handoff_inbox', { all: true })) as Page;
    expect(all.items.map((i) => i.id)).toEqual([done.id, open.id]);
  });

  it('handoff_sent: what I sent and is still open, per-recipient status and nudges', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['member', 'admin']);
    ok(await w.call('member', 'handoff_set_status', { handoff: sent.ref, status: 'working' }));
    ok(await w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: id(w, 'admin') }));

    const listed = ok(await w.call('owner', 'handoff_sent')) as Page;
    expect(listed.items.map((i) => i.id)).toEqual([sent.id]);
    const byId = new Map(listed.items[0]?.recipients.map((r) => [r.member.id, r]));
    expect(byId.get(id(w, 'member'))).toMatchObject({ status: 'working', nudgeCount: 0 });
    expect(byId.get(id(w, 'admin'))).toMatchObject({ status: 'new', nudgeCount: 1 });
    // Once everybody is done it is no longer open.
    ok(await w.call('owner', 'handoff_close_for', { handoff: sent.ref }));
    expect((ok(await w.call('owner', 'handoff_sent')) as Page).items).toEqual([]);
  });

  it('handoff_get: take marks downloaded and returns the text', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['member'], { body: 'The text of the handoff' });
    const before = ok(await w.call('member', 'handoff_inbox')) as Page;
    expect(before.items[0]?.myStatus).toBe('new');

    const taken = ok(await w.call('member', 'handoff_get', { handoff: sent.ref }));

    expect(taken.handoff.body).toBe('The text of the handoff');
    expect(taken.handoff.myStatus).toBe('downloaded');
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, sent.id));
    expect(row?.status).toBe('downloaded');
  });

  it('handoff_set_status: downloaded, working, done', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['member']);
    for (const status of ['downloaded', 'working', 'done']) {
      const moved = ok(await w.call('member', 'handoff_set_status', { handoff: sent.ref, status }));
      expect(moved.status).toBe(status);
    }
    expect(
      await w.call('member', 'handoff_set_status', { handoff: sent.ref, status: 'downloaded' }),
    ).toMatchObject({ isError: true, data: { error: 'invalid_transition' } });
  });

  it('handoff_nudge: one per hour per person and handoff', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['member']);
    const nudge = () =>
      w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: id(w, 'member') });
    // The window closed at 61 s: 100 s after the send.
    w.advance(39);
    ok(await nudge());
    w.advance(3599);
    expect(await nudge()).toMatchObject({ isError: true, data: { error: 'nudge_too_soon' } });
    w.advance(1);
    ok(await nudge());
  });

  it('handoff_cancel: gone from inboxes', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['member', 'admin']);
    expect(ok(await w.call('owner', 'handoff_cancel', { handoff: sent.ref }))).toEqual({
      cancelled: true,
    });
    for (const who of ['member', 'admin'] as const) {
      expect((ok(await w.call(who, 'handoff_inbox', { all: true })) as Page).items).toEqual([]);
      expect(await w.call(who, 'handoff_get', { handoff: sent.ref })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });
    }
  });

  it('handoff_close_for: no notification, can reopen', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['member']);
    await w.db.orm.delete(event).where(eq(event.workspaceId, w.f.workspaceId));

    ok(await w.call('owner', 'handoff_close_for', { handoff: sent.ref }));

    const types = (
      await w.db.orm
        .select({ type: event.type })
        .from(event)
        .where(and(eq(event.workspaceId, w.f.workspaceId), eq(event.subjectType, 'handoff')))
        .orderBy(asc(event.ord))
    ).map((row) => row.type);
    expect(types).toEqual(['handoff.closed_for']);
    const reopened = ok(
      await w.call('member', 'handoff_set_status', { handoff: sent.ref, status: 'working' }),
    );
    expect(reopened.status).toBe('working');
    const listed = ok(await w.call('owner', 'handoff_sent')) as Page;
    expect(listed.items[0]?.recipients[0]).toMatchObject({
      status: 'working',
      closedBySender: false,
    });
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, sent.id));
    expect(row?.closedBySenderAt).toBeNull();
  });

  it('handoff_read_file: a text attachment up to 200 KB', async () => {
    const w = await world();
    const staged = ok(
      await w.call('owner', 'attachment_upload_url', { path: 'doc/readme.txt', size: 16 }),
    );
    w.putUpload(staged.upload, new TextEncoder().encode('Read me, please.'));
    await published(w, 'owner', ['member'], { attachments: [staged.fileId] });

    expect(ok(await w.call('member', 'handoff_read_file', { file: staged.fileId }))).toEqual({
      path: 'doc/readme.txt',
      text: 'Read me, please.',
      truncated: false,
    });
  });

  it('team_list: handle, name, activation', async () => {
    const w = await world();
    const { people } = ok(await w.call('member', 'team_list'));
    const owner = people.find((p: { id: string }) => p.id === id(w, 'owner'));
    expect(owner).toEqual({
      id: id(w, 'owner'),
      handle: w.f.members.owner.handle,
      name: w.f.members.owner.name,
      activated: false,
    });
  });

  it('team_load: per person open handoffs', async () => {
    const w = await world();
    const sent = await published(w, 'owner', ['admin']);
    const { people } = ok(await w.call('member', 'team_load'));
    const admin = people.find((p: { id: string }) => p.id === id(w, 'admin'));
    expect(admin.open.map((o: { ref: string }) => o.ref)).toEqual([sent.ref]);
    expect(people.find((p: { id: string }) => p.id === id(w, 'member')).open).toEqual([]);
  });

  it('handoff_report: last week, this week, N days, from/until', async () => {
    const w = await world();
    await published(w, 'owner', ['admin']);
    // T0 is Tuesday 1 December: last week is 23-30 November. The report is read the next day at 10:00.
    w.t.clock.current = new Date('2026-12-02T10:00:00Z');
    const sentIn = async (args: Record<string, unknown>) =>
      ok(await w.call('member', 'handoff_report', args)).totals.sent;
    expect(await sentIn({ period: 'last_week' })).toBe(0);
    expect(await sentIn({ period: 'this_week' })).toBe(1);
    expect(await sentIn({ period: 'days', days: 3 })).toBe(1);
    expect(await sentIn({ from: '2026-12-01', until: '2026-12-01' })).toBe(1);
    expect(await sentIn({ from: '2026-11-01', until: '2026-11-30' })).toBe(0);
  });
});

describe.skipIf(!databaseUrl)('limits that hold across the doors', () => {
  const getDb = useSharedDatabase();
  const worlds: HandoffWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });
  async function world() {
    const w = await handoffWorld(getDb(), { at: T0 });
    worlds.push(w);
    return w;
  }
  const id = (w: HandoffWorld, who: Who) => w.f.members[who].id;
  async function released(w: HandoffWorld, to: Who[] = ['member']) {
    const answer = await w.call('owner', 'handoff_send', {
      to: to.map((who) => id(w, who)),
      title: 'Cross-door',
      body: 'text',
    });
    await w.release();
    return asObject(answer).handoff as { ref: string; id: string };
  }

  it('a nudge through MCP then through the web route inside the hour is refused', async () => {
    const w = await world();
    const sent = await released(w);
    const first = await w.call('owner', 'handoff_nudge', {
      handoff: sent.ref,
      recipient: id(w, 'member'),
    });
    expect(first.isError).toBe(false);
    w.advance(600);

    const web = await w.rest('owner', 'POST', `/handoffs/${sent.id}/nudge`, {
      recipientId: id(w, 'member'),
    });

    expect(web.status).toBe(429);
    expect((await web.json()) as { error: string }).toMatchObject({ error: 'nudge_too_soon' });
    expect(Number(web.headers.get('retry-after'))).toBe(3000);
    expect(await w.eventsOf('handoff.nudged')).toHaveLength(1);
  });

  it('the other way round: a web nudge, then MCP inside the hour is refused', async () => {
    const w = await world();
    const sent = await released(w);
    const web = await w.rest('owner', 'POST', `/handoffs/${sent.id}/nudge`, {
      recipientId: id(w, 'member'),
    });
    expect(web.status).toBe(200);

    expect(
      await w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: id(w, 'member') }),
    ).toMatchObject({ isError: true, data: { error: 'nudge_too_soon' } });
    expect(await w.eventsOf('handoff.nudged')).toHaveLength(1);
  });

  it('two nudges at once (MCP and REST) make one', async () => {
    const w = await world();
    const sent = await released(w);
    // Both doors are open first: the race is about the nudge, not about signing in.
    await w.rest('owner', 'GET', '/handoffs/sent');
    await w.clientOf('owner');

    const [tool, web] = await Promise.all([
      w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: id(w, 'member') }),
      w.rest('owner', 'POST', `/handoffs/${sent.id}/nudge`, { recipientId: id(w, 'member') }),
    ]);

    expect([!tool.isError, web.status === 200].filter(Boolean)).toHaveLength(1);
    expect(await w.eventsOf('handoff.nudged')).toHaveLength(1);
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, sent.id));
    expect(row?.nudgeCount).toBe(1);
  });

  it('a send retried with the same key through MCP and REST makes one handoff', async () => {
    const w = await world();
    const content = { title: 'Retried', body: 'same text' };
    const viaTool = asObject(
      await w.call('owner', 'handoff_send', {
        to: [id(w, 'member')],
        ...content,
        idempotency_key: 'door-1',
      }),
    ).handoff;

    const viaWeb = await w.rest(
      'owner',
      'POST',
      '/handoffs',
      { ...content, recipientIds: [id(w, 'member')] },
      { 'idempotency-key': 'door-1' },
    );

    expect(viaWeb.status).toBe(201);
    expect(viaWeb.headers.get('idempotent-replayed')).toBe('true');
    expect(((await viaWeb.json()) as { handoff: { id: string } }).handoff.id).toBe(viaTool.id);
    // And the tool again after the web: still one.
    const again = asObject(
      await w.call('owner', 'handoff_send', {
        to: [id(w, 'member')],
        ...content,
        idempotency_key: 'door-1',
      }),
    ).handoff;
    expect(again.id).toBe(viaTool.id);
    const rows = await w.db.orm
      .select()
      .from(handoff)
      .where(eq(handoff.workspaceId, w.f.workspaceId));
    expect(rows).toHaveLength(1);
  });

  it('a send made first through REST is the one a retry through MCP finds', async () => {
    const w = await world();
    const content = { title: 'Web first', body: 'same text' };
    const viaWeb = await w.rest(
      'owner',
      'POST',
      '/handoffs',
      { ...content, recipientIds: [id(w, 'member')] },
      { 'idempotency-key': 'door-2' },
    );
    const webId = ((await viaWeb.json()) as { handoff: { id: string } }).handoff.id;

    const viaTool = await w.call('owner', 'handoff_send', {
      to: [id(w, 'member')],
      ...content,
      idempotency_key: 'door-2',
    });

    expect(asObject(viaTool).handoff.id).toBe(webId);
  });

  it('release writes handoff.sent once after 60 s for a handoff sent through MCP', async () => {
    const w = await world();
    const sent = asObject(
      await w.call('owner', 'handoff_send', {
        to: [id(w, 'member'), id(w, 'admin')],
        title: 'Held',
        body: 'x',
      }),
    ).handoff;

    w.advance(59);
    await w.release0();
    expect(await w.eventsOf('handoff.sent')).toHaveLength(0);

    w.advance(1);
    await w.release0();
    await w.release0();
    const events = await w.eventsOf('handoff.sent');
    expect(events).toHaveLength(1);
    // The release is the system's doing, whichever door the send came through.
    expect(events[0]).toMatchObject({ subjectId: sent.id, client: 'system' });
    expect(((events[0]?.data ?? {}) as { recipientIds: string[] }).recipientIds.sort()).toEqual(
      [id(w, 'member'), id(w, 'admin')].sort(),
    );
  });
});
