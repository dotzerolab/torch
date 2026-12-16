import { handoff, handoffRecipient, member } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { getReport } from './report.ts';
import { cancelRow, got, releaseRow, send, setRow } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/report.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

// 2026-12-16 is a Wednesday: "last week" is 7-14 December, "this week" 14-21 December.
const NOW = new Date('2026-12-16T10:00:00.000Z');
const day = (iso: string) => new Date(`${iso}T09:00:00.000Z`);

describe.skipIf(!databaseUrl)('handoff report', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    /** A handoff created and released on `released`, then each recipient put in a status at `when`. */
    const sent = async (
      from: Who,
      to: Who[],
      released: string,
      over: { title?: string; extra?: Record<string, unknown> } = {},
    ) => {
      const created = await send(w, from, to, { now: day(released), ...over });
      await releaseRow(w, created.id, new Date(day(released).getTime() + 60_000));
      return created;
    };
    const finish = async (id: string, who: Who, on: string) =>
      setRow(w, id, f.members[who].id, 'done', day(on));
    const report = async (
      who: Who,
      spec: Parameters<typeof getReport>[2] = { period: 'last_week' },
      now = NOW,
    ) => getReport(db.orm, await actorOf(db, f, who), spec, { now });
    return { ...w, who, sent, finish, report };
  }

  it('the period is the caller week in the caller zone', async () => {
    const w = await world();
    await w.db.orm
      .update(member)
      .set({ timezone: 'Europe/Rome' })
      .where(eq(member.id, w.f.members.member.id));
    const value = got(await w.report('member', { period: 'last_week' })).value;
    expect(value.period).toEqual({
      from: '2026-12-06T23:00:00.000Z',
      until: '2026-12-13T23:00:00.000Z',
    });
    const owner = got(await w.report('owner', { period: 'last_week' })).value;
    expect(owner.period.from).toBe('2026-12-07T00:00:00.000Z');
  });

  it('a range that cannot be used is a 400', async () => {
    const w = await world();
    expect(await w.report('member', { from: '2026-12-10', until: '2026-12-09' })).toMatchObject({
      ok: false,
      status: 400,
      code: 'invalid_input',
    });
    expect(await w.report('member', { period: 'days', days: 0 })).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it('a guest gets 403', async () => {
    const w = await world();
    expect(await w.report('guest')).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
  });

  it('totals count a handoff in the period it was released, done in the period done_at falls in', async () => {
    const w = await world();
    const inside = await w.sent('owner', ['admin', 'member'], '2026-12-08');
    await w.sent('owner', ['admin'], '2026-12-01'); // released before the period
    await w.sent('owner', ['admin'], '2026-12-15'); // released after it
    await w.finish(inside.id, 'admin', '2026-12-09');
    const { totals } = got(await w.report('owner')).value;
    expect(totals).toEqual({
      sent: 1,
      recipientsReached: 2,
      done: 1,
      closedBySender: 0,
      open: 1,
      canceled: 0,
    });
  });

  it('a handoff sent last week and finished this week counts as sent last week and done this week', async () => {
    const w = await world();
    const item = await w.sent('owner', ['admin'], '2026-12-09');
    await w.finish(item.id, 'admin', '2026-12-15');
    const last = got(await w.report('owner', { period: 'last_week' })).value;
    const current = got(await w.report('owner', { period: 'this_week' })).value;
    expect([last.totals.sent, last.totals.done]).toEqual([1, 0]);
    expect([current.totals.sent, current.totals.done]).toEqual([0, 1]);
    expect(last.sent.map((row) => row.handoffId)).toEqual([item.id]);
    expect(current.closed.map((row) => row.handoffId)).toEqual([item.id]);
  });

  it('closed by sender counts as closed and as closedBySender', async () => {
    const w = await world();
    const item = await w.sent('owner', ['admin', 'member'], '2026-12-08');
    await w.finish(item.id, 'admin', '2026-12-09');
    await w.finish(item.id, 'member', '2026-12-10');
    await w.db.orm
      .update(handoffRecipient)
      .set({ closedBySenderAt: day('2026-12-10') })
      .where(
        and(
          eq(handoffRecipient.handoffId, item.id),
          eq(handoffRecipient.memberId, w.f.members.member.id),
        ),
      );
    const value = got(await w.report('owner')).value;
    expect(value.totals).toMatchObject({ done: 2, closedBySender: 1, open: 0 });
    expect(value.closed.map((row) => [row.recipients[0]?.id, row.closedBySender]).sort()).toEqual(
      [
        [w.f.members.admin.id, false],
        [w.f.members.member.id, true],
      ].sort(),
    );
  });

  it('canceled handoffs are not in sent or closed, and are counted as canceled', async () => {
    const w = await world();
    const gone = await w.sent('owner', ['admin'], '2026-12-08');
    await w.finish(gone.id, 'admin', '2026-12-09');
    await cancelRow(w, gone.id, day('2026-12-10'));
    await w.sent('owner', ['member'], '2026-12-08');
    const value = got(await w.report('owner')).value;
    expect(value.totals).toMatchObject({ sent: 1, done: 0, canceled: 1 });
    expect(value.sent.map((row) => row.handoffId)).not.toContain(gone.id);
    expect(value.closed).toEqual([]);
  });

  it('unreleased handoffs are not in the report', async () => {
    const w = await world();
    await send(w, 'owner', ['admin'], { now: day('2026-12-08') });
    const value = got(await w.report('owner')).value;
    expect(value.totals.sent).toBe(0);
    expect(value.sent).toEqual([]);
  });

  it('per person counts received, done and open for each recipient', async () => {
    const w = await world();
    const a = await w.sent('owner', ['admin', 'member'], '2026-12-08');
    await w.sent('owner', ['admin'], '2026-12-09');
    await w.finish(a.id, 'admin', '2026-12-10');
    const { perPerson } = got(await w.report('owner')).value;
    const row = (who: Who) => perPerson.find((p) => p.person.id === w.f.members[who].id);
    expect(row('admin')).toMatchObject({ received: 2, done: 1, open: 1 });
    expect(row('member')).toMatchObject({ received: 1, done: 0, open: 1 });
    expect(row('owner')).toBeUndefined();
  });

  it('per project groups the null project as one row', async () => {
    const w = await world();
    const a = await w.sent('owner', ['admin'], '2026-12-08', { extra: { project: 'apollo' } });
    await w.sent('owner', ['admin'], '2026-12-09', { extra: { project: 'apollo' } });
    await w.sent('owner', ['member'], '2026-12-09');
    await w.sent('owner', ['member'], '2026-12-10');
    await w.finish(a.id, 'admin', '2026-12-10');
    const { perProject } = got(await w.report('owner')).value;
    expect(perProject).toHaveLength(2);
    expect(perProject.find((p) => p.project === 'apollo')).toMatchObject({
      sent: 2,
      done: 1,
      open: 1,
    });
    expect(perProject.find((p) => p.project === null)).toMatchObject({ sent: 2, done: 0, open: 2 });
  });

  describe('to look at', () => {
    const lookAt = async (w: Awaited<ReturnType<typeof world>>) =>
      got(await w.report('owner', { period: 'this_week' })).value.toLookAt;

    it('lists open handoffs older than 7 days, nudged 3 or more times, and working with no change for 3 days, each once with the strongest reason', async () => {
      const w = await world();
      const old = await w.sent('owner', ['admin'], '2026-12-08'); // 8 days old, new
      const nudged = await w.sent('owner', ['member'], '2026-12-14');
      const stuck = await w.sent('admin', ['member'], '2026-12-14');
      const fresh = await w.sent('owner', ['outsider'], '2026-12-15');
      const both = await w.sent('admin', ['owner'], '2026-12-01'); // old AND nudged AND working
      await setRow(w, nudged.id, w.f.members.member.id, 'new', day('2026-12-14'));
      await w.db.orm
        .update(handoffRecipient)
        .set({ nudgeCount: 3 })
        .where(
          and(
            eq(handoffRecipient.handoffId, nudged.id),
            eq(handoffRecipient.memberId, w.f.members.member.id),
          ),
        );
      await setRow(w, stuck.id, w.f.members.member.id, 'working', day('2026-12-12'));
      await setRow(w, fresh.id, w.f.members.outsider.id, 'working', day('2026-12-15'));
      await setRow(w, both.id, w.f.members.owner.id, 'working', day('2026-12-02'));
      await w.db.orm
        .update(handoffRecipient)
        .set({ nudgeCount: 4 })
        .where(eq(handoffRecipient.handoffId, both.id));
      const list = await lookAt(w);
      const reasons = Object.fromEntries(list.map((row) => [row.handoffId, row.reason]));
      expect(reasons).toEqual({
        [old.id]: 'old',
        [nudged.id]: 'nudged',
        [stuck.id]: 'stuck',
        [both.id]: 'nudged',
      });
      expect(list).toHaveLength(4);
    });

    it('does not list done, canceled or unreleased handoffs', async () => {
      const w = await world();
      const done = await w.sent('owner', ['admin'], '2026-12-01');
      const canceled = await w.sent('owner', ['admin'], '2026-12-01');
      await send(w, 'owner', ['admin'], { now: day('2026-12-01') });
      await w.finish(done.id, 'admin', '2026-12-05');
      await cancelRow(w, canceled.id, day('2026-12-05'));
      expect(await lookAt(w)).toEqual([]);
    });

    it('a handoff with two open recipients appears once per recipient', async () => {
      const w = await world();
      const item = await w.sent('owner', ['admin', 'member'], '2026-12-01');
      const list = await lookAt(w);
      expect(list.map((row) => row.handoffId)).toEqual([item.id, item.id]);
      expect(new Set(list.map((row) => row.recipient.id)).size).toBe(2);
    });
  });

  it('another workspace never shows up', async () => {
    const w = await world();
    const other = await createWorkspaceFixture(w.db.orm);
    const o = { db: w.db, f: other };
    const created = await send(o, 'owner', ['admin'], { now: day('2026-12-08') });
    await releaseRow(o, created.id, new Date(day('2026-12-08').getTime() + 60_000));
    const value = got(await w.report('owner')).value;
    expect(value.totals.sent).toBe(0);
    expect(JSON.stringify(value)).not.toContain(created.id);
  });

  it('the report carries titles and numbers, never a body, a message or a file name', async () => {
    const w = await world();
    const item = await w.sent('owner', ['admin'], '2026-12-08', {
      title: 'Quarterly numbers',
      extra: { message: 'SECRET-MESSAGE-TEXT' },
    });
    await w.db.orm.update(handoff).set({ body: 'SECRET-BODY-TEXT' }).where(eq(handoff.id, item.id));
    await w.finish(item.id, 'admin', '2026-12-09');
    const raw = JSON.stringify(got(await w.report('member')).value);
    expect(raw).toContain('Quarterly numbers');
    expect(raw).not.toContain('SECRET-BODY-TEXT');
    expect(raw).not.toContain('SECRET-MESSAGE-TEXT');
    expect(raw).not.toMatch(/"(body|message)"/);
  });
});
