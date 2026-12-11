import { type HandoffStatus, handoff, handoffRecipient } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { listInbox, listSent } from './query.ts';
import { cancelHandoff, closeFor, setRecipientStatus } from './status.ts';
import { at, cancelRow, clock, got, releaseRow, send, setRow } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/status.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

type Target = 'downloaded' | 'working' | 'done';
// from -> target -> what the service answers: the new status, 'noop' (the same status again) or 409.
const TABLE: [HandoffStatus, Target, HandoffStatus | 'noop' | 409][] = [
  ['new', 'downloaded', 'downloaded'],
  ['new', 'working', 'working'],
  ['new', 'done', 'done'],
  ['downloaded', 'downloaded', 'noop'],
  ['downloaded', 'working', 'working'],
  ['downloaded', 'done', 'done'],
  ['working', 'downloaded', 409],
  ['working', 'working', 'noop'],
  ['working', 'done', 'done'],
  ['done', 'downloaded', 409],
  ['done', 'working', 'working'],
  ['done', 'done', 'noop'],
];

describe.skipIf(!databaseUrl)('status, cancel and close for', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    const recipientRow = async (handoffId: string, name: Who) => {
      const [row] = await db.orm
        .select()
        .from(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, handoffId),
            eq(handoffRecipient.memberId, f.members[name].id),
          ),
        );
      if (!row) throw new Error('no recipient row');
      return row;
    };
    /** A released handoff owner -> member, with the member's row put in `status`. */
    const released = async (status: HandoffStatus = 'new', to: Who[] = ['member']) => {
      const sent = await send(w, 'owner', to);
      await releaseRow(w, sent.id);
      if (status !== 'new') await setRow(w, sent.id, f.members.member.id, status, at(70));
      return sent;
    };
    return { ...w, who, recipientRow, released };
  }

  it.each(TABLE)('from %s to %s: %s', async (from, to, expected) => {
    const w = await world();
    const sent = await w.released(from);
    const before = await w.recipientRow(sent.id, 'member');
    const result = await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, to, {
      now: clock(at(500)),
    });
    if (expected === 409) {
      expect(result).toMatchObject({ ok: false, status: 409, code: 'invalid_transition' });
      expect((await w.recipientRow(sent.id, 'member')).status).toBe(from);
      return;
    }
    const value = got(result).value;
    const after = await w.recipientRow(sent.id, 'member');
    if (expected === 'noop') {
      expect(after.status).toBe(from);
      expect(after.statusChangedAt.toISOString()).toBe(before.statusChangedAt.toISOString());
    } else {
      expect(value.status).toBe(expected);
      expect(after.status).toBe(expected);
      expect(after.statusChangedAt.toISOString()).toBe(at(500).toISOString());
      expect(after.doneAt?.toISOString() ?? null).toBe(
        expected === 'done' ? at(500).toISOString() : null,
      );
    }
  });

  it('only the recipient sets their own status; the sender and others get 404', async () => {
    const w = await world();
    const sent = await w.released('new', ['member', 'admin']);
    for (const name of ['owner', 'guest', 'outsider'] as const) {
      expect(
        await setRecipientStatus(w.db.orm, await w.who(name), sent.id, 'working'),
        name,
      ).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    }
    // One recipient never moves another's row.
    got(await setRecipientStatus(w.db.orm, await w.who('admin'), sent.id, 'working'));
    expect((await w.recipientRow(sent.id, 'member')).status).toBe('new');
    expect((await w.recipientRow(sent.id, 'admin')).status).toBe('working');
  });

  it('a reopen clears done_at and closed_by_sender_at', async () => {
    const w = await world();
    const sent = await w.released();
    got(
      await closeFor(w.db.orm, await w.who('owner'), sent.id, undefined, { now: clock(at(100)) }),
    );
    const closed = await w.recipientRow(sent.id, 'member');
    expect(closed.closedBySenderAt?.toISOString()).toBe(at(100).toISOString());
    expect(closed.doneAt).not.toBeNull();
    const reopened = got(
      await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working', {
        now: clock(at(200)),
      }),
    ).value;
    expect(reopened).toMatchObject({ status: 'working', closedBySender: false });
    const after = await w.recipientRow(sent.id, 'member');
    expect(after.doneAt).toBeNull();
    expect(after.closedBySenderAt).toBeNull();
  });

  it('done by the recipient is not a close by the sender', async () => {
    const w = await world();
    const sent = await w.released();
    got(await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'done'));
    expect((await w.recipientRow(sent.id, 'member')).closedBySenderAt).toBeNull();
  });

  it('cancel by the sender removes the handoff from every inbox and sent default list', async () => {
    const w = await world();
    const sent = await w.released('new', ['member', 'admin']);
    const owner = await w.who('owner');
    got(await cancelHandoff(w.db.orm, owner, sent.id, { now: clock(at(300)) }));
    for (const name of ['member', 'admin'] as const) {
      const inbox = got(
        await listInbox(w.db.orm, await w.who(name), { includeClosed: true }),
      ).value;
      expect(inbox.handoffs, name).toEqual([]);
    }
    expect(got(await listSent(w.db.orm, owner, {})).value.handoffs).toEqual([]);
    const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
    expect(row?.canceledAt?.toISOString()).toBe(at(300).toISOString());
    // Again: no change.
    got(await cancelHandoff(w.db.orm, owner, sent.id, { now: clock(at(400)) }));
    const [again] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
    expect(again?.canceledAt?.toISOString()).toBe(at(300).toISOString());
  });

  it('cancel works before release and the handoff never leaves', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    got(await cancelHandoff(w.db.orm, await w.who('owner'), sent.id));
    const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
    expect(row?.canceledAt).not.toBeNull();
    expect(row?.releasedAt).toBeNull();
  });

  it('cancel by a recipient, an admin or an owner who is not the sender is 404', async () => {
    const w = await world();
    const sent = await send(w, 'member', ['guest']);
    await releaseRow(w, sent.id);
    for (const name of ['guest', 'admin', 'owner'] as const) {
      expect(await cancelHandoff(w.db.orm, await w.who(name), sent.id), name).toMatchObject({
        ok: false,
        status: 404,
      });
    }
    const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
    expect(row?.canceledAt).toBeNull();
  });

  it('close for all skips recipients already done', async () => {
    const w = await world();
    const sent = await w.released('new', ['member', 'admin', 'guest']);
    await setRow(w, sent.id, w.f.members.admin.id, 'done', at(70));
    const result = got(
      await closeFor(w.db.orm, await w.who('owner'), sent.id, undefined, { now: clock(at(100)) }),
    ).value;
    expect([...result.closed].sort()).toEqual([w.f.members.member.id, w.f.members.guest.id].sort());
    // The recipient who had finished themselves keeps their own time and is not marked as closed by the sender.
    const admin = await w.recipientRow(sent.id, 'admin');
    expect(admin.doneAt?.toISOString()).toBe(at(70).toISOString());
    expect(admin.closedBySenderAt).toBeNull();
  });

  it('close for named recipients closes only those, and a name that is not a recipient is 422', async () => {
    const w = await world();
    const sent = await w.released('new', ['member', 'admin']);
    const owner = await w.who('owner');
    const some = got(
      await closeFor(w.db.orm, owner, sent.id, [w.f.members.admin.id], { now: clock(at(100)) }),
    ).value;
    expect(some.closed).toEqual([w.f.members.admin.id]);
    expect((await w.recipientRow(sent.id, 'member')).status).toBe('new');
    expect(await closeFor(w.db.orm, owner, sent.id, [w.f.members.guest.id])).toMatchObject({
      ok: false,
      status: 422,
      code: 'invalid_recipient',
    });
  });

  it('close for marks closed_by_sender and the recipient can reopen it', async () => {
    const w = await world();
    const sent = await w.released();
    got(await closeFor(w.db.orm, await w.who('owner'), sent.id));
    const row = await w.recipientRow(sent.id, 'member');
    expect(row).toMatchObject({ status: 'done' });
    expect(row.closedBySenderAt).not.toBeNull();
    got(await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working'));
    expect((await w.recipientRow(sent.id, 'member')).status).toBe('working');
  });

  it('close for by anyone but the sender is 404', async () => {
    const w = await world();
    const sent = await w.released();
    for (const name of ['member', 'admin', 'guest'] as const) {
      expect(await closeFor(w.db.orm, await w.who(name), sent.id), name).toMatchObject({
        ok: false,
        status: 404,
      });
    }
  });

  it('closeFor an unreleased handoff is 409 not_released', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    expect(await closeFor(w.db.orm, await w.who('owner'), sent.id)).toMatchObject({
      ok: false,
      status: 409,
      code: 'not_released',
    });
    expect((await w.recipientRow(sent.id, 'member')).status).toBe('new');
  });

  it('status on a canceled handoff is 404, and so is closing one', async () => {
    const w = await world();
    const sent = await w.released();
    await cancelRow(w, sent.id, at(80));
    expect(
      await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working'),
    ).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await closeFor(w.db.orm, await w.who('owner'), sent.id)).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('status on an unreleased handoff is 404 for the recipient', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    expect(
      await setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working'),
    ).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('two status changes at once end in a valid state', async () => {
    const w = await world();
    const actor = await w.who('member');
    for (let i = 0; i < 10; i++) {
      const sent = await w.released();
      const results = await Promise.all([
        setRecipientStatus(w.db.orm, actor, sent.id, 'working'),
        setRecipientStatus(w.db.orm, actor, sent.id, 'done'),
        setRecipientStatus(w.db.orm, actor, sent.id, 'working'),
      ]);
      for (const result of results) {
        // Every call answers a success or the refusal of a step back; none fails any other way.
        expect(result.ok || (result.status === 409 && result.code === 'invalid_transition')).toBe(
          true,
        );
      }
      const row = await w.recipientRow(sent.id, 'member');
      expect(['working', 'done']).toContain(row.status);
      expect(row.doneAt !== null).toBe(row.status === 'done');
    }
  });
});
