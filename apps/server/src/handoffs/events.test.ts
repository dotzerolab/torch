import { event, handoff, handoffRecipient } from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { readEvents } from '../events/read.ts';
import { loadClientActor } from '../permissions/load-actor.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { V1_EVENT_TYPES } from '../v1/feed.ts';
import { eventsQuery } from '../v1/schemas.ts';

// Failure injection for the outbox write only: one test makes it throw to prove the change rolls back with it.
const fault = vi.hoisted(() => ({ failEvents: false }));
vi.mock('./events.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./events.ts')>();
  return {
    ...actual,
    recordHandoffEvent: async (...args: Parameters<typeof actual.recordHandoffEvent>) => {
      if (fault.failEvents) throw new Error('outbox is down');
      return actual.recordHandoffEvent(...args);
    },
  };
});

import { nudgeHandoff } from './nudge.ts';
import { takeHandoff } from './query.ts';
import { releaseDue } from './release.ts';
import { sendHandoff, undoSend } from './send.ts';
import { cancelHandoff, closeFor, setRecipientStatus } from './status.ts';
import { at, clock, got, nextKey, releaseRow, send, setRow, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/events.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const TITLE = 'Secret title of a handoff';
const BODY = 'Secret body of a handoff';
const MESSAGE = 'Secret one-line message';

describe.skipIf(!databaseUrl)('handoff events', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    const events = async () =>
      db.orm
        .select()
        .from(event)
        .where(and(eq(event.workspaceId, f.workspaceId), eq(event.subjectType, 'handoff')))
        .orderBy(asc(event.ord));
    return { ...w, who, events };
  }

  const sendSecret = (
    w: { db: ReturnType<typeof getDb>; f: Awaited<ReturnType<typeof world>>['f'] },
    to: Who[],
  ) => send(w, 'owner', to, { title: TITLE, body: BODY, extra: { message: MESSAGE } });

  it('releaseDue writes handoff.sent once and the withdrawn one writes none', async () => {
    const w = await world();
    const kept = await sendSecret(w, ['member', 'admin']);
    const withdrawn = await send(w, 'owner', ['member']);
    got(await undoSend(w.db.orm, await w.who('owner'), withdrawn.id, { now: clock(at(5)) }));
    expect(await w.events()).toEqual([]);

    await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId });
    await releaseDue(w.db.orm, { now: clock(at(62)), workspaceId: w.f.workspaceId });
    const rows = await w.events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'handoff.sent',
      version: 1,
      teamId: null,
      subjectType: 'handoff',
      subjectId: kept.id,
      actorId: w.f.members.owner.id,
    });
    expect(rows[0]?.data).toEqual({
      handoffId: kept.id,
      number: kept.number,
      recipientIds: [w.f.members.admin.id, w.f.members.member.id].sort(),
    });
  });

  it('each action writes exactly its event type with ids only', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const member = await w.who('member');
    const sent = await sendSecret(w, ['member', 'admin']);
    await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId });

    got(await takeHandoff(w.db.orm, member, sent.id, { now: clock(at(70)) }));
    got(await setRecipientStatus(w.db.orm, member, sent.id, 'working', { now: clock(at(80)) }));
    got(await setRecipientStatus(w.db.orm, member, sent.id, 'working', { now: clock(at(81)) })); // no-op: no event
    got(await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.admin.id, { now: clock(at(90)) }));
    got(await closeFor(w.db.orm, owner, sent.id, [w.f.members.admin.id], { now: clock(at(100)) }));
    got(await cancelHandoff(w.db.orm, owner, sent.id, { now: clock(at(110)) }));

    const rows = await w.events();
    expect(rows.map((row) => row.type)).toEqual([
      'handoff.sent',
      'handoff.recipient_status_changed',
      'handoff.recipient_status_changed',
      'handoff.nudged',
      'handoff.closed_for',
      'handoff.canceled',
    ]);
    expect(rows.map((row) => row.data)).toEqual([
      expect.objectContaining({ handoffId: sent.id }),
      { handoffId: sent.id, recipientId: w.f.members.member.id, from: 'new', to: 'downloaded' },
      { handoffId: sent.id, recipientId: w.f.members.member.id, from: 'downloaded', to: 'working' },
      { handoffId: sent.id, recipientId: w.f.members.admin.id, nudgeCount: 1 },
      { handoffId: sent.id, recipientIds: [w.f.members.admin.id] },
      { handoffId: sent.id },
    ]);
    for (const row of rows) {
      const json = JSON.stringify(row);
      for (const secret of [TITLE, BODY, MESSAGE]) expect(json).not.toContain(secret);
      for (const key of ['title', 'body', 'message', 'fileName', 'files']) {
        expect(Object.keys(row.data)).not.toContain(key);
      }
    }
  });

  it('a reopen and a status forward from new each write one status event', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    await releaseRow(w, sent.id);
    const member = await w.who('member');
    got(await setRecipientStatus(w.db.orm, member, sent.id, 'done'));
    got(await setRecipientStatus(w.db.orm, member, sent.id, 'working'));
    const changes = (await w.events()).map((row) => row.data);
    expect(changes).toEqual([
      expect.objectContaining({ from: 'new', to: 'done' }),
      expect.objectContaining({ from: 'done', to: 'working' }),
    ]);
  });

  it('canceling an unreleased handoff writes no event: it never existed for events', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    got(await cancelHandoff(w.db.orm, await w.who('owner'), sent.id));
    expect(await w.events()).toEqual([]);
  });

  it('a refused or rolled back change writes no event', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const refused = await sendHandoff(
      w.db.orm,
      owner,
      { title: 'x', body: '', recipientIds: [w.f.members.owner.id] },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(refused.ok).toBe(false);
    expect(await w.events()).toEqual([]);

    const sent = await send(w, 'owner', ['member']);
    await releaseRow(w, sent.id);
    await w.db.orm.delete(event).where(eq(event.workspaceId, w.f.workspaceId));
    fault.failEvents = true;
    try {
      await expect(
        setRecipientStatus(w.db.orm, await w.who('member'), sent.id, 'working'),
      ).rejects.toThrow('outbox is down');
    } finally {
      fault.failEvents = false;
    }
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, sent.id));
    expect(row?.status).toBe('new');
    expect(await w.events()).toEqual([]);
  });

  it('the release of a handoff rolls back with its event', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    fault.failEvents = true;
    try {
      await expect(
        releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId }),
      ).rejects.toThrow('outbox is down');
    } finally {
      fault.failEvents = false;
    }
    const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
    expect(row?.releasedAt).toBeNull();
  });

  it('readEvents for an owner, an admin, a member, a guest and a service account never returns handoff events', async () => {
    const w = await world();
    const sent = await sendSecret(w, ['member', 'admin', 'guest']);
    await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId });
    got(await takeHandoff(w.db.orm, await w.who('member'), sent.id));
    expect((await w.events()).length).toBeGreaterThan(1);

    const service = await makeServiceToken(w.db, w.f, {
      teamIds: [w.f.teams.eng.id, w.f.teams.ops.id],
    });
    const readers = [
      ...(await Promise.all(
        (['owner', 'admin', 'member', 'guest', 'outsider'] as const).map((n) => w.who(n)),
      )),
      await loadClientActor(w.db.orm, w.f.workspaceId, service.accountId, 'api', 'service'),
    ];
    for (const reader of readers) {
      if (!reader) throw new Error('no reader');
      const page = got(await readEvents(w.db.orm, reader, { limit: 200 })).value;
      expect(page.events.filter((e) => e.type.startsWith('handoff.'))).toEqual([]);
      expect(page.events.filter((e) => e.subject.type === 'handoff')).toEqual([]);
      // Even when asked for them by type.
      const asked = got(
        await readEvents(w.db.orm, reader, { types: ['handoff.sent', 'handoff.nudged'] }),
      ).value;
      expect(asked.events).toEqual([]);
    }
  });

  it('a handoff event is numbered at commit like the others', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    await releaseRow(w, sent.id);
    await w.db.orm.delete(event).where(eq(event.workspaceId, w.f.workspaceId));
    const member = await w.who('member');
    got(await takeHandoff(w.db.orm, member, sent.id));
    got(await setRecipientStatus(w.db.orm, member, sent.id, 'working'));
    got(await setRecipientStatus(w.db.orm, member, sent.id, 'done'));
    const seqs = (await w.events()).map((row) => row.seq);
    expect(seqs.every((s) => s !== null)).toBe(true);
    const numbers = seqs as number[];
    for (let i = 1; i < numbers.length; i++) expect(numbers[i]).toBe((numbers[i - 1] ?? 0) + 1);
  });
});

describe('the integrator feed has no handoff type', () => {
  it('V1_EVENT_TYPES contains no handoff type', () => {
    for (const type of V1_EVENT_TYPES) expect(type).not.toContain('handoff');
  });

  it('the v1 feed refuses types=handoff.sent', () => {
    expect(eventsQuery.safeParse({ types: 'handoff.sent' }).success).toBe(false);
    expect(eventsQuery.safeParse({ types: 'issue.created,handoff.nudged' }).success).toBe(false);
    expect(eventsQuery.safeParse({ types: 'issue.created' }).success).toBe(true);
  });
});
