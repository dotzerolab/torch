import { handoff, handoffRecipient, issue } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { getHandoff, getThread, listInbox, listSent, takeHandoff } from './query.ts';
import { at, cancelRow, clock, got, releaseRow, send, setRow, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/query.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('read handoffs', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    return { ...w, who };
  }

  it('a recipient reads a released handoff and the sender reads it before release', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    expect(got(await getHandoff(w.db.orm, await w.who('owner'), sent.id)).value.title).toBe(
      sent.title,
    );
    await releaseRow(w, sent.id);
    const seen = got(await getHandoff(w.db.orm, await w.who('member'), sent.id)).value;
    expect(seen.body).toBe(sent.body);
    expect(seen.sender.id).toBe(w.f.members.owner.id);
  });

  it('a recipient of an unreleased handoff gets 404', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    const actor = await w.who('member');
    for (const call of [
      getHandoff(w.db.orm, actor, sent.id),
      takeHandoff(w.db.orm, actor, sent.id),
      getThread(w.db.orm, actor, sent.id),
    ]) {
      expect(await call).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    }
    expect(got(await listInbox(w.db.orm, actor, {})).value.handoffs).toEqual([]);
  });

  it('an owner, an admin, a member and a guest who are not parties get 404 on get, take and thread', async () => {
    const w = await world();
    // Sent from the outsider to the member, released: nobody else is a party.
    const sent = await send(w, 'outsider', ['member']);
    await releaseRow(w, sent.id);
    for (const name of ['owner', 'admin', 'guest'] as const) {
      const actor = await w.who(name);
      for (const call of [
        getHandoff(w.db.orm, actor, sent.id),
        takeHandoff(w.db.orm, actor, sent.id),
        getThread(w.db.orm, actor, sent.id),
      ]) {
        expect(await call, name).toMatchObject({ ok: false, status: 404, code: 'not_found' });
      }
      expect(got(await listInbox(w.db.orm, actor, {})).value.handoffs, name).toEqual([]);
      expect(got(await listSent(w.db.orm, actor, {})).value.handoffs, name).toEqual([]);
    }
    // The member is a party: a member who is not one is the same refusal.
    const third = await send(w, 'owner', ['admin']);
    await releaseRow(w, third.id);
    expect(await getHandoff(w.db.orm, await w.who('member'), third.id)).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('a canceled handoff is 404 for recipients and visible to the sender only with includeClosed', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    await releaseRow(w, sent.id);
    await cancelRow(w, sent.id, at(70));
    const recipient = await w.who('member');
    expect(await getHandoff(w.db.orm, recipient, sent.id)).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(
      got(await listInbox(w.db.orm, recipient, { includeClosed: true })).value.handoffs,
    ).toEqual([]);
    const sender = await w.who('owner');
    expect(got(await listSent(w.db.orm, sender, {})).value.handoffs).toEqual([]);
    const all = got(await listSent(w.db.orm, sender, { includeClosed: true })).value.handoffs;
    expect(all.map((h) => h.id)).toEqual([sent.id]);
    expect(all[0]?.canceledAt).toBe(at(70).toISOString());
  });

  it('an issue link to a team the recipient cannot see is null for the recipient and present for the sender', async () => {
    const w = await world();
    // OPS is private: owner and member are in it, the admin is not.
    const ops = w.f.issues.ops[0];
    const [row] = await w.db.orm
      .select()
      .from(issue)
      .where(eq(issue.id, ops?.id ?? ''));
    const sent = await send(w, 'owner', ['admin', 'member'], { extra: { issueId: ops?.id } });
    await releaseRow(w, sent.id);
    const forSender = got(await getHandoff(w.db.orm, await w.who('owner'), sent.id)).value;
    expect(forSender.issue).toMatchObject({ id: ops?.id, title: row?.title });
    const forAdmin = got(await getHandoff(w.db.orm, await w.who('admin'), sent.id)).value;
    expect(forAdmin.issue).toBeNull();
    expect(JSON.stringify(forAdmin)).not.toContain(row?.title ?? 'x');
    const forMember = got(await getHandoff(w.db.orm, await w.who('member'), sent.id)).value;
    expect(forMember.issue?.id).toBe(ops?.id);
  });

  it("a recipient sees the other recipients' names but not their status or nudges", async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member', 'admin']);
    await releaseRow(w, sent.id);
    await w.db.orm
      .update(handoffRecipient)
      .set({ nudgeCount: 2, lastNudgedAt: at(100) })
      .where(eq(handoffRecipient.handoffId, sent.id));
    const seen = got(await getHandoff(w.db.orm, await w.who('member'), sent.id)).value;
    const mine = seen.recipients.find((r) => r.member.id === w.f.members.member.id);
    const other = seen.recipients.find((r) => r.member.id === w.f.members.admin.id);
    expect(mine).toMatchObject({ status: 'new', nudgeCount: 2, unreachable: false });
    expect(other?.member.name).toBe(w.f.members.admin.name);
    expect(other).toMatchObject({
      status: null,
      statusChangedAt: null,
      closedBySender: null,
      nudgeCount: null,
      lastNudgedAt: null,
      unreachable: null,
    });
    const forSender = got(await getHandoff(w.db.orm, await w.who('owner'), sent.id)).value;
    expect(forSender.recipients.every((r) => r.nudgeCount === 2)).toBe(true);
  });

  it('a guest recipient does not see co-recipients outside their teams, and a member sees all', async () => {
    const w = await world();
    // The guest shares ENG with owner, admin and member, and no team with the outsider.
    const sent = await send(w, 'owner', ['guest', 'outsider', 'admin']);
    await releaseRow(w, sent.id);
    const names = (dto: { recipients: { member: { id: string } }[] }) =>
      dto.recipients.map((r) => r.member.id).sort();
    const guestSees = got(await getHandoff(w.db.orm, await w.who('guest'), sent.id)).value;
    expect(names(guestSees)).toEqual([w.f.members.guest.id, w.f.members.admin.id].sort());
    expect(JSON.stringify(guestSees)).not.toContain(w.f.members.outsider.name);
    expect(JSON.stringify(guestSees)).not.toContain(w.f.members.outsider.handle);
    expect(guestSees.sender.id).toBe(w.f.members.owner.id);
    // A member recipient sees every co-recipient; the sender sees all of them too.
    const memberSees = got(await getHandoff(w.db.orm, await w.who('outsider'), sent.id)).value;
    expect(names(memberSees)).toHaveLength(3);
    const senderSees = got(await getHandoff(w.db.orm, await w.who('owner'), sent.id)).value;
    expect(names(senderSees)).toHaveLength(3);
    // The inbox and the thread use the same DTO.
    const inbox = got(await listInbox(w.db.orm, await w.who('guest'), {})).value.handoffs;
    expect(names(inbox[0] ?? { recipients: [] })).toEqual(names(guestSees));
    const thread = got(await getThread(w.db.orm, await w.who('guest'), sent.id)).value.handoffs;
    expect(names(thread[0] ?? { recipients: [] })).toEqual(names(guestSees));
  });

  it('replyToId is null for a viewer who is not a party to the parent', async () => {
    const w = await world();
    const a = await send(w, 'owner', ['member'], { title: 'A', now: at(0) });
    await releaseRow(w, a.id, at(61));
    const b = await send(w, 'member', ['admin'], {
      title: 'B',
      now: at(100),
      extra: { replyToId: a.id },
    });
    await releaseRow(w, b.id, at(161));
    // The admin is not party to A: B shows no link to it. The member (party to both) and the sender see it.
    expect(got(await getHandoff(w.db.orm, await w.who('admin'), b.id)).value.replyToId).toBeNull();
    expect(got(await getHandoff(w.db.orm, await w.who('member'), b.id)).value.replyToId).toBe(a.id);
  });

  it('take marks downloaded once and never lowers working or done', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    await releaseRow(w, sent.id);
    const actor = await w.who('member');
    const first = got(await takeHandoff(w.db.orm, actor, sent.id, { now: clock(at(100)) })).value;
    expect(first.recipients[0]).toMatchObject({
      status: 'downloaded',
      statusChangedAt: at(100).toISOString(),
    });
    // Once: a second take changes nothing, not even the time.
    const second = got(await takeHandoff(w.db.orm, actor, sent.id, { now: clock(at(200)) })).value;
    expect(second.recipients[0]?.statusChangedAt).toBe(at(100).toISOString());

    for (const status of ['working', 'done'] as const) {
      await setRow(w, sent.id, w.f.members.member.id, status);
      const kept = got(await takeHandoff(w.db.orm, actor, sent.id, { now: clock(at(300)) })).value;
      expect(kept.recipients[0]?.status).toBe(status);
    }
    const [row] = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(and(eq(handoffRecipient.handoffId, sent.id)));
    expect(row?.downloadedAt?.toISOString()).toBe(at(100).toISOString());
  });

  it('take by the sender changes no status', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    const seen = got(await takeHandoff(w.db.orm, await w.who('owner'), sent.id)).value;
    expect(seen.recipients[0]?.status).toBe('new');
  });

  it('inbox lists open handoffs only, newest first, includeClosed adds done', async () => {
    const w = await world();
    const a = await send(w, 'owner', ['member'], { title: 'First', now: at(0) });
    const b = await send(w, 'admin', ['member'], { title: 'Second', now: at(10) });
    const c = await send(w, 'owner', ['member'], { title: 'Third', now: at(20) });
    for (const h of [a, b, c]) await releaseRow(w, h.id, at(100));
    await setRow(w, b.id, w.f.members.member.id, 'done');
    await setRow(w, c.id, w.f.members.member.id, 'working');
    const actor = await w.who('member');
    const open = got(await listInbox(w.db.orm, actor, {})).value.handoffs;
    expect(open.map((h) => h.title)).toEqual(['Third', 'First']);
    const all = got(await listInbox(w.db.orm, actor, { includeClosed: true })).value.handoffs;
    expect(all.map((h) => h.title)).toEqual(['Third', 'Second', 'First']);
  });

  it('sent lists an unreleased handoff with releaseAt, and hides ones every recipient closed', async () => {
    const w = await world();
    const pending = await send(w, 'owner', ['member'], { title: 'Pending', now: at(0) });
    const closed = await send(w, 'owner', ['member'], { title: 'Closed', now: at(5) });
    await releaseRow(w, closed.id);
    await setRow(w, closed.id, w.f.members.member.id, 'done');
    const sender = await w.who('owner');
    const open = got(await listSent(w.db.orm, sender, {})).value.handoffs;
    expect(open.map((h) => h.title)).toEqual(['Pending']);
    expect(open[0]).toMatchObject({ releaseAt: at(60).toISOString(), releasedAt: null });
    expect(pending.id).toBe(open[0]?.id);
    const all = got(await listSent(w.db.orm, sender, { includeClosed: true })).value.handoffs;
    expect(all.map((h) => h.title)).toEqual(['Closed', 'Pending']);
    // Nobody else's sent list holds them.
    expect(got(await listSent(w.db.orm, await w.who('member'), {})).value.handoffs).toEqual([]);
  });

  it('a thread shows only the messages the viewer is a party to', async () => {
    const w = await world();
    const a = await send(w, 'owner', ['member'], { title: 'A', now: at(0) });
    await releaseRow(w, a.id, at(61));
    const b = await send(w, 'member', ['admin'], {
      title: 'B',
      now: at(100),
      extra: { replyToId: a.id },
    });
    await releaseRow(w, b.id, at(161));
    const c = await send(w, 'admin', ['owner'], {
      title: 'C',
      now: at(200),
      extra: { replyToId: b.id },
    });
    await releaseRow(w, c.id, at(261));
    const titles = async (who: Who, from: string) =>
      got(await getThread(w.db.orm, await w.who(who), from)).value.handoffs.map((h) => h.title);
    // The owner is party to A (sender) and C (recipient) but not to B: B is skipped, the rest stays.
    expect(await titles('owner', a.id)).toEqual(['A', 'C']);
    expect(await titles('owner', c.id)).toEqual(['A', 'C']);
    expect(await titles('member', b.id)).toEqual(['A', 'B']);
    expect(await titles('admin', b.id)).toEqual(['B', 'C']);
    // A viewer who is not a party to the handoff the thread is asked of gets 404.
    expect(await getThread(w.db.orm, await w.who('admin'), a.id)).toMatchObject({ status: 404 });
  });

  it('a missing link in the chain does not break the rest', async () => {
    const w = await world();
    const a = await send(w, 'owner', ['member'], { title: 'A', now: at(0) });
    const b = await send(w, 'owner', ['member'], {
      title: 'B',
      now: at(1),
      extra: { replyToId: a.id },
    });
    const c = await send(w, 'owner', ['member'], {
      title: 'C',
      now: at(2),
      extra: { replyToId: b.id },
    });
    for (const h of [a, b, c]) await releaseRow(w, h.id);
    await w.db.orm.delete(handoff).where(eq(handoff.id, b.id));
    const actor = await w.who('owner');
    expect(got(await getThread(w.db.orm, actor, c.id)).value.handoffs.map((h) => h.title)).toEqual([
      'C',
    ]);
    expect(got(await getThread(w.db.orm, actor, a.id)).value.handoffs.map((h) => h.title)).toEqual([
      'A',
    ]);
  });

  it('a thread follows replies down and branches', async () => {
    const w = await world();
    const a = await send(w, 'owner', ['member'], { title: 'A', now: at(0) });
    const r1 = await send(w, 'owner', ['member'], {
      title: 'R1',
      now: at(1),
      extra: { replyToId: a.id },
    });
    const r2 = await send(w, 'owner', ['member'], {
      title: 'R2',
      now: at(2),
      extra: { replyToId: a.id },
    });
    for (const h of [a, r1, r2]) await releaseRow(w, h.id);
    const thread = got(await getThread(w.db.orm, await w.who('member'), r2.id)).value.handoffs;
    expect(thread.map((h) => h.title)).toEqual(['A', 'R1', 'R2']);
  });

  it('inbox pagination has no duplicate or hole across 120 handoffs sent at the same millisecond', async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) {
      const sent = await send(w, 'owner', ['member'], { title: `Same ms ${i}`, now: T0 });
      ids.push(sent.id);
    }
    await w.db.orm
      .update(handoff)
      .set({ releasedAt: at(60) })
      .where(eq(handoff.workspaceId, w.f.workspaceId));
    const actor = await w.who('member');
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = got(
        await listInbox(w.db.orm, actor, { limit: 50, ...(cursor ? { cursor } : {}) }),
      ).value;
      seen.push(...result.handoffs.map((h) => h.id));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen)).toEqual(new Set(ids));
  }, 60_000);

  it('a page is 50 by default and 100 at most, and a bad cursor is 400', async () => {
    const w = await world();
    const actor = await w.who('member');
    expect(await listInbox(w.db.orm, actor, { cursor: 'not a cursor!' })).toMatchObject({
      ok: false,
      status: 400,
      code: 'invalid_input',
    });
    expect(await listSent(w.db.orm, actor, { limit: 0 })).toMatchObject({ ok: false, status: 400 });
    expect(await listSent(w.db.orm, actor, { limit: 101 })).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("another workspace's id is 404", async () => {
    const w = await world();
    const other = await createWorkspaceFixture(w.db.orm);
    const sent = await send({ db: w.db, f: other }, 'owner', ['member']);
    for (const name of ['owner', 'member'] as const) {
      expect(await getHandoff(w.db.orm, await w.who(name), sent.id)).toMatchObject({ status: 404 });
    }
    expect(await getHandoff(w.db.orm, await w.who('owner'), 'not-a-uuid')).toMatchObject({
      status: 404,
    });
  });
});
