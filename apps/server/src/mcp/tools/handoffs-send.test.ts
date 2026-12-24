import { handoff, handoffAttachment, mcpCall } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listInbox } from '../../handoffs/query.ts';
import { releaseDue } from '../../handoffs/release.ts';
import { sendHandoff } from '../../handoffs/send.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { asObject, type HandoffWorld, handoffWorld } from '../../test/mcp-handoff-world.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { uploadCurlLine } from './handoffs-curl.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[mcp/tools/handoffs-send.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('handoff tools: send, cancel, upload', () => {
  const getDb = useSharedDatabase();
  const worlds: HandoffWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
    vi.restoreAllMocks();
  });

  async function world() {
    const w = await handoffWorld(getDb());
    worlds.push(w);
    return w;
  }
  const idOf = (w: HandoffWorld, who: Who) => w.f.members[who].id;
  const sendAs = (w: HandoffWorld, from: Who, to: Who[], extra: Record<string, unknown> = {}) =>
    w.call(from, 'handoff_send', {
      to: to.map((who) => idOf(w, who)),
      title: 'Please review the release notes',
      body: 'The **draft** is in the folder.',
      ...extra,
    });

  describe('handoff_send', () => {
    it('send with two recipients returns undoUntil 60 s ahead and no notification exists yet', async () => {
      const w = await world();

      const answer = await sendAs(w, 'owner', ['member', 'admin'], { message: 'two minutes' });

      expect(answer.isError).toBe(false);
      const data = asObject(answer);
      expect(data.handoff.ref).toMatch(/^H-\d+$/);
      expect(data.handoff.url).toBe(`${w.t.appUrl}/inbox/handoffs/${data.handoff.id}`);
      expect(data.undoUntil).toBe(new Date(w.t.clock.current.getTime() + 60_000).toISOString());
      expect(Object.keys(data).sort()).toEqual(['handoff', 'undoUntil']);
      // Held: no event, no notification, no mail, and the recipients cannot see it.
      expect(await w.eventsOf('handoff.sent')).toHaveLength(0);
      expect(await w.notifications()).toHaveLength(0);
      await w.t.flush();
      expect(w.t.mailer.sent).toHaveLength(0);
      const member = await actorOf(w.db, w.f, 'member');
      const inbox = await listInbox(w.db.orm, member);
      expect(inbox.ok && inbox.value.handoffs).toEqual([]);
    });

    it('the same idempotency_key twice makes one handoff', async () => {
      const w = await world();

      const first = await sendAs(w, 'owner', ['member'], { idempotency_key: 'retry-1' });
      const second = await sendAs(w, 'owner', ['member'], { idempotency_key: 'retry-1' });
      const other = await sendAs(w, 'owner', ['member'], { idempotency_key: 'retry-2' });

      expect(asObject(second).handoff.id).toBe(asObject(first).handoff.id);
      expect(asObject(other).handoff.id).not.toBe(asObject(first).handoff.id);
      const rows = await w.db.orm
        .select()
        .from(handoff)
        .where(eq(handoff.senderId, idOf(w, 'owner')));
      expect(rows.filter((row) => row.workspaceId === w.f.workspaceId)).toHaveLength(2);
    });

    it('the key is the one of the REST route: the same key and content through the service replay the tool send', async () => {
      const w = await world();
      const first = await sendAs(w, 'owner', ['member'], { idempotency_key: 'shared-key' });

      const replay = await sendHandoff(
        w.db.orm,
        await actorOf(w.db, w.f, 'owner'),
        {
          title: 'Please review the release notes',
          body: 'The **draft** is in the folder.',
          recipientIds: [idOf(w, 'member')],
        },
        { idempotencyKey: 'shared-key', now: w.t.now },
      );

      expect(replay.ok && replay.replayed).toBe(true);
      expect(replay.ok && replay.value.id).toBe(asObject(first).handoff.id);
    });

    it('the same idempotency_key twice with an attachment answers the first handoff, the file already attached', async () => {
      const w = await world();
      const staged = asObject(
        await w.call('owner', 'attachment_upload_url', { path: 'docs/a.txt', size: 5 }),
      );
      w.putUpload(staged.upload, new Uint8Array(5).fill(7));
      const args = { attachments: [staged.fileId], idempotency_key: 'retry-with-file' };

      const first = await sendAs(w, 'owner', ['member'], args);
      // The answer was lost: the client sends the same thing again.
      const second = await sendAs(w, 'owner', ['member'], args);

      expect(first.isError).toBe(false);
      expect(second).toEqual(first);
      const rows = await w.db.orm
        .select()
        .from(handoff)
        .where(eq(handoff.senderId, idOf(w, 'owner')));
      expect(rows).toHaveLength(1);
      const [file] = await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.id, staged.fileId));
      expect(file).toMatchObject({ status: 'ready', handoffId: asObject(first).handoff.id });
    });

    it('without a key a retry is a new handoff (no hidden key is derived from the content)', async () => {
      const w = await world();
      const first = await sendAs(w, 'owner', ['member']);
      const second = await sendAs(w, 'owner', ['member']);
      expect(asObject(second).handoff.id).not.toBe(asObject(first).handoff.id);
    });

    it('an attachment uploaded through the presigned form and not completed is completed by send', async () => {
      const w = await world();
      const staged = asObject(
        await w.call('owner', 'attachment_upload_url', { path: 'docs/a.txt', size: 5 }),
      );
      w.putUpload(staged.upload, new Uint8Array(5).fill(7));
      const [pending] = await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.id, staged.fileId));
      expect(pending?.status).toBe('pending');

      const answer = await sendAs(w, 'owner', ['member'], { attachments: [staged.fileId] });

      expect(answer.isError).toBe(false);
      const [row] = await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.id, staged.fileId));
      expect(row).toMatchObject({ status: 'ready', handoffId: asObject(answer).handoff.id });
    });

    it('an attachment whose bytes never arrived keeps the service refusal and the file stays staged', async () => {
      const w = await world();
      const staged = asObject(
        await w.call('owner', 'attachment_upload_url', { path: 'docs/a.txt', size: 5 }),
      );

      const answer = await sendAs(w, 'owner', ['member'], { attachments: [staged.fileId] });

      expect(answer).toMatchObject({ isError: true, data: { error: 'file_rejected' } });
      expect(await w.handoffRows()).toEqual([]);
    });

    it('an attachment of another person is invalid_attachment, the same answer as an id that does not exist', async () => {
      const w = await world();
      const theirs = asObject(
        await w.call('admin', 'attachment_upload_url', { path: 'secret/plan.txt', size: 5 }),
      );
      w.putUpload(theirs.upload, new Uint8Array(5).fill(1));

      const stolen = await sendAs(w, 'owner', ['member'], { attachments: [theirs.fileId] });
      const missing = await sendAs(w, 'owner', ['member'], { attachments: [crypto.randomUUID()] });
      const notAnId = await sendAs(w, 'owner', ['member'], { attachments: ['nope'] });

      for (const answer of [stolen, missing, notAnId]) {
        expect(answer).toMatchObject({ isError: true, data: { error: 'invalid_attachment' } });
      }
      expect(asObject(stolen).message).toBe(asObject(missing).message);
      expect(JSON.stringify([stolen, missing, notAnId])).not.toContain(theirs.fileId);
      // The other person's file was not touched: still pending, still theirs, no handoff.
      const [row] = await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.id, theirs.fileId));
      expect(row).toMatchObject({ status: 'pending', handoffId: null });
    });

    it('unresolved recipients are named by position, never echoed', async () => {
      const w = await world();
      const stranger = crypto.randomUUID();

      const answer = await w.call('owner', 'handoff_send', {
        to: [idOf(w, 'member'), 'nobody@example.test', stranger, 'someone-else'],
        title: 'x',
        body: 'y',
      });

      expect(answer).toMatchObject({ isError: true, data: { error: 'invalid_input' } });
      const message = String(asObject(answer).message);
      expect(message).toContain('2');
      expect(message).toContain('3');
      expect(message).toContain('4');
      expect(message).not.toMatch(/position[^.]*\b1\b/);
      for (const value of ['nobody@example.test', stranger, 'someone-else']) {
        expect(JSON.stringify(answer)).not.toContain(value);
      }
      expect(await w.handoffRows()).toEqual([]);
    });

    it('a person the sender cannot reach is the same refusal as one who does not exist', async () => {
      const w = await world();
      // A guest sees only the people of their teams: the outsider is in none.
      const answer = await w.call('guest', 'handoff_send', {
        to: [idOf(w, 'outsider')],
        title: 'x',
        body: 'y',
      });
      const missing = await w.call('guest', 'handoff_send', {
        to: [crypto.randomUUID()],
        title: 'x',
        body: 'y',
      });
      expect(answer).toEqual(missing);
      expect(answer.isError).toBe(true);
    });

    it('the sender cannot send to themselves', async () => {
      const w = await world();
      const answer = await w.call('owner', 'handoff_send', { to: ['me'], title: 'x', body: 'y' });
      expect(answer).toMatchObject({ isError: true, data: { error: 'invalid_recipient' } });
    });

    it('an issue the sender cannot see is not_found', async () => {
      const w = await world();
      const answer = await sendAs(w, 'owner', ['member'], { issue: 'NOPE-1' });
      expect(answer).toMatchObject({ isError: true, data: { error: 'not_found' } });
    });

    it('what the send points at is judged before the recipients: a hidden parent is not_found even when a recipient does not resolve', async () => {
      const w = await world();
      const other = asObject(await sendAs(w, 'owner', ['member']));
      const answer = await w.call('admin', 'handoff_send', {
        to: ['nobody@example.test'],
        title: 'x',
        body: 'y',
        replyTo: other.handoff.ref,
      });
      expect(answer).toMatchObject({ isError: true, data: { error: 'not_found' } });
    });

    it('a reply to a handoff the sender is not a party to is not_found', async () => {
      const w = await world();
      const other = asObject(await sendAs(w, 'owner', ['member']));
      const answer = await sendAs(w, 'admin', ['member'], { replyTo: other.handoff.ref });
      expect(answer).toMatchObject({ isError: true, data: { error: 'not_found' } });
    });
  });

  describe('handoff_cancel', () => {
    it('cancel at 59 s withdraws: no notification, no email, gone for recipients', async () => {
      const w = await world();
      const sent = asObject(await sendAs(w, 'owner', ['member', 'admin']));
      w.advance(59);

      const answer = await w.call('owner', 'handoff_cancel', { handoff: sent.handoff.ref });

      expect(answer).toEqual({ isError: false, data: { withdrawn: true } });
      // The 60 s mark passes: the release job finds nothing to publish.
      w.advance(5);
      expect(await releaseDue(w.db.orm, { now: w.t.now, workspaceId: w.f.workspaceId })).toEqual({
        released: 0,
      });
      expect(await w.eventsOf('handoff.sent')).toHaveLength(0);
      expect(await w.eventsOf('handoff.canceled')).toHaveLength(0);
      expect(await w.notifications()).toHaveLength(0);
      await w.t.flush();
      expect(w.t.mailer.sent).toHaveLength(0);
      expect(await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.handoff.id))).toEqual(
        [],
      );
      // Gone for everybody: the sender asks again and it does not exist.
      expect(await w.call('owner', 'handoff_cancel', { handoff: sent.handoff.id })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });
    });

    it('cancel at 61 s cancels: recipients no longer see it, and they were told once it was sent', async () => {
      const w = await world();
      const sent = asObject(await sendAs(w, 'owner', ['member', 'admin']));
      w.advance(61);
      await releaseDue(w.db.orm, { now: w.t.now, workspaceId: w.f.workspaceId });
      expect(await w.eventsOf('handoff.sent')).toHaveLength(1);
      const member = await actorOf(w.db, w.f, 'member');
      const before = await listInbox(w.db.orm, member);
      expect(before.ok && before.value.handoffs.map((h) => h.id)).toEqual([sent.handoff.id]);

      const answer = await w.call('owner', 'handoff_cancel', { handoff: sent.handoff.ref });

      expect(answer).toEqual({ isError: false, data: { cancelled: true } });
      expect(await w.eventsOf('handoff.canceled')).toHaveLength(1);
      const after = await listInbox(w.db.orm, member, { includeClosed: true });
      expect(after.ok && after.value.handoffs).toEqual([]);
      const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.handoff.id));
      expect(row?.canceledAt?.toISOString()).toBe(w.t.clock.current.toISOString());
    });

    it('cancel at 61 s before the release job ran cancels it unreleased: it is never released', async () => {
      const w = await world();
      const sent = asObject(await sendAs(w, 'owner', ['member']));
      w.advance(61);

      const answer = await w.call('owner', 'handoff_cancel', { handoff: sent.handoff.id });

      expect(answer).toEqual({ isError: false, data: { cancelled: true } });
      expect(await releaseDue(w.db.orm, { now: w.t.now, workspaceId: w.f.workspaceId })).toEqual({
        released: 0,
      });
      expect(await w.eventsOf('handoff.sent')).toHaveLength(0);
    });

    it('cancel by a recipient is not_found, and the handoff is untouched', async () => {
      const w = await world();
      const sent = asObject(await sendAs(w, 'owner', ['member']));
      w.advance(61);
      await releaseDue(w.db.orm, { now: w.t.now, workspaceId: w.f.workspaceId });

      const answer = await w.call('member', 'handoff_cancel', { handoff: sent.handoff.ref });
      const missing = await w.call('member', 'handoff_cancel', { handoff: 'H-999999' });

      expect(answer).toMatchObject({ isError: true, data: { error: 'not_found' } });
      expect(answer).toEqual(missing);
      const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.handoff.id));
      expect(row?.canceledAt).toBeNull();
    });

    it('an owner or admin who is not a party gets the same not_found, by reference and by id', async () => {
      const w = await world();
      const sent = asObject(await sendAs(w, 'member', ['outsider']));
      w.advance(61);
      await releaseDue(w.db.orm, { now: w.t.now, workspaceId: w.f.workspaceId });

      const missing = await w.call('owner', 'handoff_cancel', { handoff: 'H-999999' });
      for (const who of ['owner', 'admin'] as const) {
        for (const ref of [sent.handoff.ref, sent.handoff.id, sent.handoff.id.toUpperCase()]) {
          expect(await w.call(who, 'handoff_cancel', { handoff: ref }), `${who} ${ref}`).toEqual(
            missing,
          );
        }
      }
      const [row] = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.handoff.id));
      expect(row?.canceledAt).toBeNull();
    });
  });

  describe('attachment_upload_url', () => {
    it('answers the file id, the form, when it expires and a curl line that carries the path', async () => {
      const w = await world();

      const answer = await w.call('member', 'attachment_upload_url', {
        path: 'src/it;type=x,"q".txt',
        size: 12,
      });

      expect(answer.isError).toBe(false);
      const data = asObject(answer);
      expect(data.fileId).toMatch(/^[0-9a-f-]{36}$/);
      expect(data.upload).toMatchObject({
        method: 'POST',
        fields: { 'Content-Type': 'application/octet-stream' },
      });
      expect(data.expiresAt).toBe(new Date(w.t.clock.current.getTime() + 900_000).toISOString());
      expect(data.curl).toBe(uploadCurlLine(data.upload, 'src/it;type=x,"q".txt'));
      expect(data.curl).toContain('--form-string');
    });

    it('the curl line quotes a field value containing a quote', async () => {
      const w = await world();
      const original = w.storage.presignUpload;
      w.storage.presignUpload = async (input) => {
        const made = await original(input);
        return { ...made, fields: { ...made.fields, policy: `a"b'c@d<e;f,g` } };
      };

      const answer = await w.call('member', 'attachment_upload_url', { path: 'a.txt', size: 3 });

      expect(asObject(answer).curl).toContain(`--form-string 'policy=a"b'\\''c@d<e;f,g'`);
    });

    it('keeps the service refusals: a path outside the folder, a file over the limit', async () => {
      const w = await world();
      expect(
        await w.call('member', 'attachment_upload_url', { path: '../x.txt', size: 3 }),
      ).toMatchObject({ isError: true, data: { error: 'invalid_input' } });
      expect(
        await w.call('member', 'attachment_upload_url', { path: 'big.bin', size: 5_000_000_000 }),
      ).toMatchObject({ isError: true, data: { error: 'file_too_large' } });
    });

    it('a storage that cannot sign is storage_unavailable, not a crash', async () => {
      const w = await world();
      w.storage.faults.presign = true;
      expect(
        await w.call('member', 'attachment_upload_url', { path: 'a.txt', size: 3 }),
      ).toMatchObject({
        isError: true,
        data: { error: 'storage_unavailable' },
      });
    });

    it('a guest may stage a file, as in the app', async () => {
      const w = await world();
      expect(
        await w.call('guest', 'attachment_upload_url', { path: 'a.txt', size: 3 }),
      ).toMatchObject({ isError: false });
    });
  });

  describe('what never reaches a log', () => {
    it('no log line and no call row holds a title, a message, a file name or a signed URL', async () => {
      const w = await world();
      const lines: string[] = [];
      for (const channel of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        });
      }
      const title = 'Quarterly numbers for the board';
      const message = 'secret-message-text';
      const path = 'private/board-notes-2026.txt';

      const staged = asObject(await w.call('owner', 'attachment_upload_url', { path, size: 4 }));
      w.putUpload(staged.upload, new Uint8Array(4));
      const sent = asObject(
        await sendAs(w, 'owner', ['member'], { title, message, attachments: [staged.fileId] }),
      );
      // Failures too: a storage outage while completing, a bad recipient.
      w.storage.faults.head = true;
      await w.call('owner', 'attachment_upload_url', { path: 'again.txt', size: 4 });
      await sendAs(w, 'owner', ['member'], { title, message, attachments: [staged.fileId] });
      w.storage.faults.head = false;
      await w.call('owner', 'handoff_send', { to: ['nobody@example.test'], title, body: message });
      await w.call('owner', 'handoff_cancel', { handoff: sent.handoff.ref });

      const logged = lines.join('\n');
      for (const secret of [
        title,
        message,
        path,
        'board-notes',
        'https://storage.example.test',
        'nobody@example.test',
      ]) {
        expect(logged, secret).not.toContain(secret);
      }
      const rows = await w.db.orm
        .select()
        .from(mcpCall)
        .where(eq(mcpCall.workspaceId, w.f.workspaceId));
      expect(rows.length).toBeGreaterThanOrEqual(5);
      for (const secret of [title, message, path, 'storage.example.test', 'nobody@example.test']) {
        expect(JSON.stringify(rows), secret).not.toContain(secret);
      }
    });
  });
});
