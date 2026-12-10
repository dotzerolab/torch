// The core operations of handoffs as one list, one test per line, at service level. The titles are the names of the
// operations other surfaces (a tool server, the web app) must offer too, so a later coverage test can find them here.
import { event, handoffRecipient } from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { nudgeHandoff } from './nudge.ts';
import { getHandoff, getThread, listInbox, listSent, takeHandoff } from './query.ts';
import { releaseDue } from './release.ts';
import { sendHandoff } from './send.ts';
import { cancelHandoff, closeFor, setRecipientStatus } from './status.ts';
import { at, clock, got, nextKey, releaseRow, send, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/parity-core.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('handoff operations', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    const published = async (from: Who, to: Who[], over: Parameters<typeof send>[3] = {}) => {
      const sent = await send(w, from, to, over);
      await releaseRow(w, sent.id);
      return sent;
    };
    return { ...w, who, published };
  }

  it('handoff_send: send to several people with Markdown text, a message, a project and reply_to', async () => {
    const w = await world();
    const first = await w.published('member', ['owner'], { title: 'First' });
    const sent = got(
      await sendHandoff(
        w.db.orm,
        await w.who('owner'),
        {
          title: 'Notes for the release',
          body: '# Heading\n\n- item **one**\n- item two\n\n`code`',
          message: 'Please read before Friday',
          recipientIds: [w.f.members.member.id, w.f.members.admin.id],
          project: 'release-2.4',
          replyToId: first.id,
        },
        { idempotencyKey: nextKey(), now: clock(T0) },
      ),
    ).value;
    expect(sent).toMatchObject({
      body: '# Heading\n\n- item **one**\n- item two\n\n`code`',
      message: 'Please read before Friday',
      project: 'release-2.4',
      replyToId: first.id,
      releasedAt: null,
    });
    expect(sent.recipients.map((r) => r.member.id).sort()).toEqual(
      [w.f.members.member.id, w.f.members.admin.id].sort(),
    );
    // Held for 60 seconds, then released to both.
    expect(
      await releaseDue(w.db.orm, { now: clock(at(60)), workspaceId: w.f.workspaceId }),
    ).toEqual({ released: 1 });
    for (const name of ['member', 'admin'] as const) {
      expect(got(await getHandoff(w.db.orm, await w.who(name), sent.id)).value.title).toBe(
        sent.title,
      );
    }
  });

  it('handoff_inbox: open handoffs, optionally all', async () => {
    const w = await world();
    const open = await w.published('owner', ['member'], { title: 'Open', now: at(0) });
    const done = await w.published('admin', ['member'], { title: 'Done', now: at(5) });
    const member = await w.who('member');
    got(await setRecipientStatus(w.db.orm, member, done.id, 'done'));
    expect(got(await listInbox(w.db.orm, member, {})).value.handoffs.map((h) => h.id)).toEqual([
      open.id,
    ]);
    expect(
      got(await listInbox(w.db.orm, member, { includeClosed: true })).value.handoffs.map(
        (h) => h.id,
      ),
    ).toEqual([done.id, open.id]);
  });

  it('handoff_sent: what I sent and is still open, per-recipient status and nudges', async () => {
    const w = await world();
    const sent = await w.published('owner', ['member', 'admin']);
    const owner = await w.who('owner');
    got(await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working'));
    got(
      await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.admin.id, { now: clock(at(100)) }),
    );
    const listed = got(await listSent(w.db.orm, owner, {})).value.handoffs;
    expect(listed.map((h) => h.id)).toEqual([sent.id]);
    const byId = new Map(listed[0]?.recipients.map((r) => [r.member.id, r]));
    expect(byId.get(w.f.members.member.id)).toMatchObject({ status: 'working', nudgeCount: 0 });
    expect(byId.get(w.f.members.admin.id)).toMatchObject({ status: 'new', nudgeCount: 1 });
    // Once everybody is done it is no longer open.
    got(await closeFor(w.db.orm, owner, sent.id));
    expect(got(await listSent(w.db.orm, owner, {})).value.handoffs).toEqual([]);
  });

  it('handoff_get: take marks downloaded and returns the text', async () => {
    const w = await world();
    const sent = await w.published('owner', ['member'], { body: 'The text of the handoff' });
    const member = await w.who('member');
    const read = got(await getHandoff(w.db.orm, member, sent.id)).value;
    expect(read.recipients[0]?.status).toBe('new');
    const taken = got(await takeHandoff(w.db.orm, member, sent.id)).value;
    expect(taken.body).toBe('The text of the handoff');
    expect(taken.recipients[0]?.status).toBe('downloaded');
    expect(got(await getThread(w.db.orm, member, sent.id)).value.handoffs).toHaveLength(1);
  });

  it('handoff_set_status: downloaded, working, done', async () => {
    const w = await world();
    const sent = await w.published('owner', ['member']);
    const member = await w.who('member');
    for (const status of ['downloaded', 'working', 'done'] as const) {
      expect(got(await setRecipientStatus(w.db.orm, member, sent.id, status)).value.status).toBe(
        status,
      );
    }
    expect(await setRecipientStatus(w.db.orm, member, sent.id, 'downloaded')).toMatchObject({
      ok: false,
      status: 409,
      code: 'invalid_transition',
    });
  });

  it('handoff_nudge: one per hour per person and handoff', async () => {
    const w = await world();
    const sent = await w.published('owner', ['member']);
    const owner = await w.who('owner');
    const to = w.f.members.member.id;
    got(await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(100)) }));
    expect(
      await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(3699)) }),
    ).toMatchObject({
      ok: false,
      status: 429,
      code: 'nudge_too_soon',
    });
    got(await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(3700)) }));
  });

  it('handoff_cancel: gone from inboxes', async () => {
    const w = await world();
    const sent = await w.published('owner', ['member', 'admin']);
    got(await cancelHandoff(w.db.orm, await w.who('owner'), sent.id));
    for (const name of ['member', 'admin'] as const) {
      const actor = await w.who(name);
      expect(got(await listInbox(w.db.orm, actor, { includeClosed: true })).value.handoffs).toEqual(
        [],
      );
      expect(await getHandoff(w.db.orm, actor, sent.id)).toMatchObject({ ok: false, status: 404 });
    }
  });

  it('handoff_close_for: no notification, can reopen', async () => {
    const w = await world();
    const sent = await w.published('owner', ['member']);
    await w.db.orm.delete(event).where(eq(event.workspaceId, w.f.workspaceId));
    got(await closeFor(w.db.orm, await w.who('owner'), sent.id));
    // A close by the sender is its own event and never a status change by the recipient, which is what tells the
    // sender "done": so nobody is notified of it.
    const types = (
      await w.db.orm
        .select({ type: event.type })
        .from(event)
        .where(and(eq(event.workspaceId, w.f.workspaceId), eq(event.subjectType, 'handoff')))
        .orderBy(asc(event.ord))
    ).map((row) => row.type);
    expect(types).toEqual(['handoff.closed_for']);
    // The recipient reopens it.
    const reopened = got(
      await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working'),
    ).value;
    expect(reopened).toMatchObject({ status: 'working', closedBySender: false });
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, sent.id));
    expect(row?.closedBySenderAt).toBeNull();
  });
});
