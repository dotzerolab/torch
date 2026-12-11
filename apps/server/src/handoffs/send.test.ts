import {
  handoff,
  handoffAttachment,
  handoffCounter,
  handoffRecipient,
  member,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { OCTET, readyFile } from './files/test-helpers.ts';
import { getHandoff } from './query.ts';
import { sendHandoff, undoSend } from './send.ts';
import { at, clock, got, nextKey, releaseRow, send, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/send.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('send a handoff', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f };
  }

  it('a send answers a handoff with number, release_at 60 s ahead and released_at null', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member', 'admin']);
    expect(sent.number).toBe(1);
    expect(sent.releasedAt).toBeNull();
    expect(sent.canceledAt).toBeNull();
    expect(sent.createdAt).toBe(T0.toISOString());
    expect(sent.releaseAt).toBe(at(60).toISOString());
    expect(sent.sender.id).toBe(w.f.members.owner.id);
    expect(sent.recipients.map((r) => r.member.id).sort()).toEqual(
      [w.f.members.member.id, w.f.members.admin.id].sort(),
    );
    expect(sent.recipients.every((r) => r.status === 'new')).toBe(true);
    expect(sent.attachments).toEqual([]);
    const second = await send(w, 'owner', ['member']);
    expect(second.number).toBe(2);
  });

  it('the number written equals the counter value', async () => {
    const w = await world();
    await send(w, 'owner', ['member']);
    const last = await send(w, 'admin', ['member']);
    const [counter] = await w.db.orm
      .select()
      .from(handoffCounter)
      .where(eq(handoffCounter.workspaceId, w.f.workspaceId));
    const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, last.id));
    expect(counter?.lastNumber).toBe(2);
    expect(row?.number).toBe(counter?.lastNumber);
  });

  it('numbers are consecutive per workspace under 20 concurrent sends and never repeat', async () => {
    const w = await world();
    const sent = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        send(w, 'owner', ['member'], { title: `Concurrent ${i}` }),
      ),
    );
    const numbers = sent.map((s) => s.number).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('numbers are independent across workspaces', async () => {
    const a = await world();
    const b = await world();
    expect((await send(a, 'owner', ['member'])).number).toBe(1);
    expect((await send(b, 'owner', ['member'])).number).toBe(1);
  });

  it('the same send twice with the same key makes one handoff', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const input = { title: 'Twice', body: 'Once', recipientIds: [w.f.members.member.id] };
    const key = nextKey();
    const first = got(
      await sendHandoff(w.db.orm, actor, input, { idempotencyKey: key, now: clock(T0) }),
    );
    const again = got(
      await sendHandoff(w.db.orm, actor, input, { idempotencyKey: key, now: clock(at(5)) }),
    );
    expect(again.replayed).toBe(true);
    expect(again.value.id).toBe(first.value.id);
    expect(again.value.number).toBe(first.value.number);
    const rows = await w.db.orm
      .select()
      .from(handoff)
      .where(eq(handoff.workspaceId, w.f.workspaceId));
    expect(rows).toHaveLength(1);
  });

  it('the same key sent at once makes one handoff', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const input = { title: 'Racing', body: '', recipientIds: [w.f.members.member.id] };
    const key = nextKey();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        sendHandoff(w.db.orm, actor, input, { idempotencyKey: key, now: clock(T0) }),
      ),
    );
    expect(new Set(results.map((r) => got(r).value.id)).size).toBe(1);
    const rows = await w.db.orm
      .select()
      .from(handoff)
      .where(eq(handoff.workspaceId, w.f.workspaceId));
    expect(rows).toHaveLength(1);
  });

  it('the same key with another body is 422', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const key = nextKey();
    const base = { title: 'One', body: 'a', recipientIds: [w.f.members.member.id] };
    got(await sendHandoff(w.db.orm, actor, base, { idempotencyKey: key, now: clock(T0) }));
    const other = await sendHandoff(
      w.db.orm,
      actor,
      { ...base, body: 'b' },
      { idempotencyKey: key, now: clock(T0) },
    );
    expect(other).toMatchObject({ ok: false, status: 422, code: 'idempotency_key_reused' });
  });

  it('send without a key is 400 idempotency_key_required', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'No key', body: '', recipientIds: [w.f.members.member.id] },
      { idempotencyKey: undefined },
    );
    expect(result).toMatchObject({ ok: false, status: 400, code: 'idempotency_key_required' });
    const rows = await w.db.orm
      .select()
      .from(handoff)
      .where(eq(handoff.workspaceId, w.f.workspaceId));
    expect(rows).toHaveLength(0);
  });

  it('a recipient the sender cannot see (guest sender) is 422 invalid_recipient, same answer as a recipient that does not exist', async () => {
    const w = await world();
    const guest = await actorOf(w.db, w.f, 'guest');
    const ask = (recipientId: string) =>
      sendHandoff(
        w.db.orm,
        guest,
        { title: 'Hidden', body: '', recipientIds: [recipientId] },
        { idempotencyKey: nextKey(), now: clock(T0) },
      );
    const hidden = await ask(w.f.members.outsider.id);
    const missing = await ask('99999999-9999-4999-8999-999999999999');
    expect(hidden).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
    expect(hidden).toEqual(missing);
    // A guest does reach a person who shares a team with them.
    got(await ask(w.f.members.member.id));
  });

  it('a guest who shares no team with the sender cannot receive: 422 invalid_recipient, same as a missing person', async () => {
    const w = await world();
    const stranger = await addMember(w.db.orm, w.f.workspaceId, 'guest');
    for (const who of ['owner', 'admin', 'member'] as const) {
      const actor = await actorOf(w.db, w.f, who);
      const ask = (recipientId: string) =>
        sendHandoff(
          w.db.orm,
          actor,
          { title: 'Closed', body: '', recipientIds: [recipientId] },
          { idempotencyKey: nextKey(), now: clock(T0) },
        );
      const refused = await ask(stranger.id);
      expect(refused, who).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
      expect(refused, who).toEqual(await ask('99999999-9999-4999-8999-999999999999'));
    }
    const rows = await w.db.orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.memberId, stranger.id));
    expect(rows).toEqual([]);
  });

  it('a guest who shares a team with the sender can receive', async () => {
    const w = await world();
    const sent = await send(w, 'member', ['guest']);
    expect(sent.recipients.map((r) => r.member.id)).toEqual([w.f.members.guest.id]);
  });

  it('a service account as recipient is 422', async () => {
    const w = await world();
    const [service] = await w.db.orm
      .insert(member)
      .values({
        workspaceId: w.f.workspaceId,
        email: 'integration@service.invalid',
        name: 'Integration',
        handle: 'integration',
        role: 'guest',
        kind: 'service',
      })
      .returning();
    const actor = await actorOf(w.db, w.f, 'owner');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'To a bot', body: '', recipientIds: [service?.id ?? ''] },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
  });

  it('the sender as recipient is 422', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'To me', body: '', recipientIds: [w.f.members.owner.id, w.f.members.member.id] },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
  });

  it('a recipient in another workspace is 422', async () => {
    const w = await world();
    const other = await createWorkspaceFixture(w.db.orm);
    const actor = await actorOf(w.db, w.f, 'owner');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'Across', body: '', recipientIds: [other.members.member.id] },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
  });

  it('a deactivated recipient is 422', async () => {
    const w = await world();
    await w.db.orm
      .update(member)
      .set({ deactivatedAt: T0 })
      .where(eq(member.id, w.f.members.member.id));
    const actor = await actorOf(w.db, w.f, 'owner');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'Gone', body: '', recipientIds: [w.f.members.member.id] },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
  });

  it('a repeated recipient is merged', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member', 'member']);
    expect(sent.recipients).toHaveLength(1);
  });

  it('replyToId of a handoff the sender is not party to is 404', async () => {
    const w = await world();
    const stranger = await send(w, 'owner', ['member']);
    const actor = await actorOf(w.db, w.f, 'admin');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'Re', body: '', recipientIds: [w.f.members.owner.id], replyToId: stranger.id },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 404, code: 'not_found' });
  });

  it('a reply to a released handoff the sender received is accepted and linked', async () => {
    const w = await world();
    const first = await send(w, 'owner', ['member']);
    await w.db.orm
      .update(handoff)
      .set({ releasedAt: at(61) })
      .where(eq(handoff.id, first.id));
    const reply = await send(w, 'member', ['owner'], { extra: { replyToId: first.id } });
    expect(reply.replyToId).toBe(first.id);
  });

  it('issueId of a team the sender cannot see is 404', async () => {
    const w = await world();
    // OPS is private: the owner and the member are in it, the admin is not.
    const ops = w.f.issues.ops[0];
    const actor = await actorOf(w.db, w.f, 'admin');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'About', body: '', recipientIds: [w.f.members.owner.id], issueId: ops?.id ?? '' },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 404, code: 'not_found' });
  });

  it('a link to a visible issue shows its identifier and title', async () => {
    const w = await world();
    const t = await freshTeam(w.db, w.f, 'HND');
    const target = await makeIssue(w.db, w.f, t.team.id, 'The linked issue');
    const sent = await send(w, 'owner', ['member'], { extra: { issueId: target.id } });
    expect(sent.issue).toEqual({
      id: target.id,
      identifier: `HND-${target.number}`,
      title: 'The linked issue',
    });
  });

  it('a title with line breaks is stored on one line', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member'], { title: '  Line one\r\nLine two‮  ' });
    expect(sent.title).toBe('Line one Line two');
    const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
    expect(row?.title).toBe('Line one Line two');
  });

  it('a project tag with a space is 400', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const result = await sendHandoff(
      w.db.orm,
      actor,
      { title: 'Tagged', body: '', recipientIds: [w.f.members.member.id], project: 'two words' },
      { idempotencyKey: nextKey(), now: clock(T0) },
    );
    expect(result).toMatchObject({ ok: false, status: 400, code: 'invalid_input' });
  });

  it('text limits are 400 and a NUL character is 400, not a database error', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const ask = (over: Record<string, unknown>) =>
      sendHandoff(
        w.db.orm,
        actor,
        { title: 'T', body: '', recipientIds: [w.f.members.member.id], ...over },
        { idempotencyKey: nextKey(), now: clock(T0) },
      );
    expect(await ask({ title: 'x'.repeat(201) })).toMatchObject({ status: 400 });
    expect(await ask({ title: '   ' })).toMatchObject({ status: 400 });
    expect(await ask({ message: 'm'.repeat(201) })).toMatchObject({ status: 400 });
    expect(await ask({ body: 'b'.repeat(100_001) })).toMatchObject({ status: 400 });
    expect(await ask({ body: 'a\u0000b' })).toMatchObject({ status: 400 });
    expect(await ask({ recipientIds: [] })).toMatchObject({ status: 400 });
    expect(await ask({ body: 'b'.repeat(100_000) })).toMatchObject({ ok: true });
    // The limit counts characters, not UTF-16 units: 100000 emoji are accepted.
    expect(await ask({ body: '😀'.repeat(100_000) })).toMatchObject({ ok: true });
  });

  describe('with files', () => {
    const sendWith = async (
      w: Awaited<ReturnType<typeof world>>,
      from: Who,
      to: Who[],
      attachmentIds: string[],
      over: { limits?: { maxFileBytes: number; maxTotalBytes: number }; key?: string } = {},
    ) =>
      sendHandoff(
        w.db.orm,
        await actorOf(w.db, w.f, from),
        {
          title: 'With files',
          body: '',
          recipientIds: to.map((who) => w.f.members[who].id),
          attachmentIds,
        },
        {
          idempotencyKey: over.key ?? nextKey(),
          now: clock(T0),
          ...(over.limits ? { limits: over.limits } : {}),
        },
      );
    const rowOf = async (w: Awaited<ReturnType<typeof world>>, id: string) => {
      const [row] = await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.id, id));
      return row;
    };

    it('a send with two ready files attaches both and lists them to sender and recipient', async () => {
      const w = await world();
      const storage = createFakeStorage();
      const a = await readyFile(w, storage, 'owner', { path: 'src/b.txt', size: 20 });
      const b = await readyFile(w, storage, 'owner', { path: 'src/a.txt', size: 10 });

      const sent = got(await sendWith(w, 'owner', ['member'], [a.id, b.id])).value;

      expect(sent.attachments).toEqual([
        { id: b.id, path: 'src/a.txt', size: 10, contentType: OCTET },
        { id: a.id, path: 'src/b.txt', size: 20, contentType: OCTET },
      ]);
      expect((await rowOf(w, a.id))?.handoffId).toBe(sent.id);
      // Released, the recipient reads the same list.
      await releaseRow(w, sent.id);
      const seen = got(await getHandoff(w.db.orm, await actorOf(w.db, w.f, 'member'), sent.id));
      expect(seen.value.attachments.map((x) => x.path)).toEqual(['src/a.txt', 'src/b.txt']);
      expect(JSON.stringify(seen.value)).not.toContain('workspaces/');
    });

    it('a send with a file of another member, a pending file, an already attached file or a duplicate path is 422 invalid_attachment', async () => {
      const w = await world();
      const storage = createFakeStorage();
      const mine = await readyFile(w, storage, 'owner', { path: 'x.txt' });
      const theirs = await readyFile(w, storage, 'admin', { path: 'y.txt' });
      const pendingId = crypto.randomUUID();
      await w.db.orm.insert(handoffAttachment).values({
        id: pendingId,
        workspaceId: w.f.workspaceId,
        uploaderId: w.f.members.owner.id,
        path: 'p.txt',
        pathKey: 'p.txt',
        sizeBytes: 5,
        storageKey: `k/${pendingId}`,
      });
      const clash = await readyFile(w, storage, 'owner', { path: 'X.TXT' });
      const first = got(await sendWith(w, 'owner', ['member'], [mine.id])).value;
      const refused = { ok: false, status: 422, code: 'invalid_attachment' };

      expect(await sendWith(w, 'owner', ['member'], [theirs.id])).toMatchObject(refused);
      expect(await sendWith(w, 'owner', ['member'], [pendingId])).toMatchObject(refused);
      expect(await sendWith(w, 'owner', ['admin'], [mine.id])).toMatchObject(refused);
      // Folded paths collide even though the names differ.
      const other = await readyFile(w, storage, 'owner', { path: 'x.txt' });
      expect(await sendWith(w, 'owner', ['member'], [other.id, clash.id])).toMatchObject(refused);
      // An id that does not exist, and one of someone else's, are the same answer.
      const unknown = await sendWith(w, 'owner', ['member'], [crypto.randomUUID()]);
      const foreign = await sendWith(w, 'owner', ['member'], [theirs.id]);
      expect(unknown).toEqual(foreign);
      expect(JSON.stringify(unknown)).not.toContain(theirs.id);
      // Nothing was attached by a refused send, and the file stayed with its first handoff.
      expect((await rowOf(w, theirs.id))?.handoffId).toBeNull();
      expect((await rowOf(w, other.id))?.handoffId).toBeNull();
      expect((await rowOf(w, mine.id))?.handoffId).toBe(first.id);
    });

    it('the total over the limit is refused at send even if each file was fine', async () => {
      const w = await world();
      const storage = createFakeStorage();
      const a = await readyFile(w, storage, 'owner', { path: 'a', size: 1000 });
      const b = await readyFile(w, storage, 'owner', { path: 'b', size: 1000 });
      const limits = { maxFileBytes: 1000, maxTotalBytes: 1500 };

      expect(await sendWith(w, 'owner', ['member'], [a.id], { limits })).toMatchObject({
        ok: true,
      });
      const c = await readyFile(w, storage, 'owner', { path: 'c', size: 1000 });
      const refused = await sendWith(w, 'owner', ['member'], [b.id, c.id], { limits });
      expect(refused).toMatchObject({
        ok: false,
        status: 422,
        code: 'invalid_attachment',
        details: { maxBytes: 1500 },
      });
    });

    it('a thousand files are attached by one send, a thousand and one are refused', async () => {
      const w = await world();
      const rows = Array.from({ length: 1000 }, (_, i) => ({
        id: crypto.randomUUID(),
        workspaceId: w.f.workspaceId,
        uploaderId: w.f.members.owner.id,
        path: `d/f${i}`,
        pathKey: `d/f${i}`,
        sizeBytes: 1,
        storageKey: `k/${crypto.randomUUID()}`,
        status: 'ready' as const,
        readyAt: new Date(),
      }));
      await w.db.orm.insert(handoffAttachment).values(rows);
      const ids = rows.map((r) => r.id);

      expect(await sendWith(w, 'owner', ['member'], [...ids, crypto.randomUUID()])).toMatchObject({
        ok: false,
        status: 400,
      });
      const sent = got(await sendWith(w, 'owner', ['member'], ids)).value;
      expect(sent.attachments).toHaveLength(1000);
    });

    it('the same file twice in one send is attached once, and a replay attaches nothing more', async () => {
      const w = await world();
      const storage = createFakeStorage();
      const a = await readyFile(w, storage, 'owner');
      const key = nextKey();

      const first = got(await sendWith(w, 'owner', ['member'], [a.id, a.id], { key }));
      const again = got(await sendWith(w, 'owner', ['member'], [a.id], { key }));

      expect(first.value.attachments).toHaveLength(1);
      expect(again.replayed).toBe(true);
      expect(again.value.id).toBe(first.value.id);
      // The same key with other files is a different request.
      const b = await readyFile(w, storage, 'owner', { path: 'b' });
      expect(await sendWith(w, 'owner', ['member'], [b.id], { key })).toMatchObject({
        ok: false,
        status: 422,
        code: 'idempotency_key_reused',
      });
    });

    it('two sends racing for one file attach it once', async () => {
      const w = await world();
      const storage = createFakeStorage();
      const a = await readyFile(w, storage, 'owner');
      const results = await Promise.all([
        sendWith(w, 'owner', ['member'], [a.id]),
        sendWith(w, 'owner', ['admin'], [a.id]),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([
        expect.objectContaining({ status: 422, code: 'invalid_attachment' }),
      ]);
    });

    it('a guest sends files to a person they can see; a refused recipient leaves the files staged', async () => {
      const w = await world();
      const storage = createFakeStorage();
      const a = await readyFile(w, storage, 'guest', { path: 'g' });
      expect(await sendWith(w, 'guest', ['outsider'], [a.id])).toMatchObject({
        ok: false,
        code: 'invalid_recipient',
      });
      expect((await rowOf(w, a.id))?.handoffId).toBeNull();
      expect(await sendWith(w, 'guest', ['member'], [a.id])).toMatchObject({ ok: true });
    });
  });

  it('a refused send leaves no handoff, no number and no key behind', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    const key = nextKey();
    const bad = {
      title: 'Bad',
      body: '',
      recipientIds: [w.f.members.outsider.id, w.f.members.owner.id],
    };
    expect(
      await sendHandoff(w.db.orm, actor, bad, { idempotencyKey: key, now: clock(T0) }),
    ).toMatchObject({ ok: false, code: 'invalid_recipient' });
    // The same key now makes a good send: the refusal did not keep the claim.
    got(
      await sendHandoff(
        w.db.orm,
        actor,
        { ...bad, recipientIds: [w.f.members.member.id] },
        { idempotencyKey: key, now: clock(T0) },
      ),
    );
    const [counter] = await w.db.orm
      .select()
      .from(handoffCounter)
      .where(eq(handoffCounter.workspaceId, w.f.workspaceId));
    expect(counter?.lastNumber).toBe(1);
  });
});

describe.skipIf(!databaseUrl)('undo send', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f };
  }

  it('undoSend inside the window deletes the handoff, its recipients and writes no event', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member', 'admin']);
    const actor = await actorOf(w.db, w.f, 'owner');
    const undone = got(await undoSend(w.db.orm, actor, sent.id, { now: clock(at(59)) }));
    expect(undone.value).toEqual({ id: sent.id });
    expect(await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id))).toEqual([]);
    expect(
      await w.db.orm.select().from(handoffRecipient).where(eq(handoffRecipient.handoffId, sent.id)),
    ).toEqual([]);
    const events = await w.db.pool.query(
      "select 1 from event where workspace_id = $1 and subject_type = 'handoff'",
      [w.f.workspaceId],
    );
    expect(events.rowCount).toBe(0);
  });

  it('undoSend at exactly release_at is 409 already_released', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    const actor = await actorOf(w.db, w.f, 'owner');
    expect(await undoSend(w.db.orm, actor, sent.id, { now: clock(at(60)) })).toMatchObject({
      ok: false,
      status: 409,
      code: 'already_released',
    });
    expect(await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id))).toHaveLength(1);
  });

  it('undoSend of a released handoff is 409 even before release_at passes on the clock', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    await w.db.orm
      .update(handoff)
      .set({ releasedAt: at(60) })
      .where(eq(handoff.id, sent.id));
    const actor = await actorOf(w.db, w.f, 'owner');
    expect(await undoSend(w.db.orm, actor, sent.id, { now: clock(at(1)) })).toMatchObject({
      status: 409,
      code: 'already_released',
    });
  });

  it('undoSend by a recipient, an admin or another member is 404', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    for (const who of ['member', 'admin', 'guest', 'outsider'] as const) {
      const actor = await actorOf(w.db, w.f, who);
      expect(await undoSend(w.db.orm, actor, sent.id, { now: clock(at(1)) }), who).toMatchObject({
        ok: false,
        status: 404,
        code: 'not_found',
      });
    }
    expect(await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id))).toHaveLength(1);
  });

  it('undoSend of an unknown or malformed id is 404', async () => {
    const w = await world();
    const actor = await actorOf(w.db, w.f, 'owner');
    expect(await undoSend(w.db.orm, actor, 'nope')).toMatchObject({ status: 404 });
    expect(await undoSend(w.db.orm, actor, '99999999-9999-4999-8999-999999999999')).toMatchObject({
      status: 404,
    });
  });

  it('a handoff replied to can still be withdrawn: the reply keeps living without the link', async () => {
    const w = await world();
    const first = await send(w, 'owner', ['member']);
    const reply = await send(w, 'owner', ['admin'], { extra: { replyToId: first.id } });
    const actor = await actorOf(w.db, w.f, 'owner');
    got(await undoSend(w.db.orm, actor, first.id, { now: clock(at(1)) }));
    const [after] = await w.db.orm
      .select()
      .from(handoff)
      .where(and(eq(handoff.id, reply.id)));
    expect(after?.replyToId).toBeNull();
  });
});
