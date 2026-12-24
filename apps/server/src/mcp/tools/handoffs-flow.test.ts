import { handoffRecipient, mcpCall } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Who } from '../../test/issue-helpers.ts';
import { asObject, type HandoffWorld, handoffWorld } from '../../test/mcp-handoff-world.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[mcp/tools/handoffs-flow.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

type Item = {
  ref: string;
  id: string;
  title: string;
  myStatus: string | null;
  body?: string;
  files?: { id: string; path: string; size: number }[];
  fileCount: number;
  recipients: {
    member: { id: string };
    status: string | null;
    nudgeCount: number | null;
    closedBySender: boolean | null;
  }[];
};
type Page = { items: Item[]; nextCursor: string | null };

describe.skipIf(!databaseUrl)('handoff tools: inbox, sent, get, status, close, nudge, read', () => {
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
  const OCTET = 'application/octet-stream';

  /** A staged and uploaded file of `who`; returns its id. */
  async function stage(w: HandoffWorld, who: Who, path: string, bytes: Uint8Array) {
    const staged = asObject(
      await w.call(who, 'attachment_upload_url', { path, size: bytes.length }),
    );
    w.storage.put(staged.upload.fields.key, bytes, OCTET);
    return staged.fileId as string;
  }

  /** Sends, optionally lets the window close and publishes it; returns the handoff the sender is given. */
  async function sendOne(
    w: HandoffWorld,
    from: Who,
    to: Who[],
    over: { released?: boolean; attachments?: string[]; title?: string } = {},
  ) {
    const answer = await w.call(from, 'handoff_send', {
      to: to.map((who) => idOf(w, who)),
      title: over.title ?? 'Please review the release notes',
      body: 'The **draft** is in the folder.',
      message: 'two minutes',
      ...(over.attachments ? { attachments: over.attachments } : {}),
    });
    expect(answer.isError).toBe(false);
    if (over.released !== false) await w.release();
    return asObject(answer).handoff as { ref: string; id: string };
  }
  const textOf = (bytes: string) => new TextEncoder().encode(bytes);

  it('the whole loop: send, inbox, get (downloaded), working, done, and the sender sees done in handoff_sent', async () => {
    const w = await world();
    const sent = await sendOne(w, 'owner', ['member']);

    const inbox = asObject(await w.call('member', 'handoff_inbox')) as Page;
    expect(inbox.items.map((item) => item.ref)).toEqual([sent.ref]);
    expect(inbox.items[0]).toMatchObject({
      myStatus: 'new',
      title: 'Please review the release notes',
    });
    // Compact by default: no body.
    expect(inbox.items[0]).not.toHaveProperty('body');
    expect(inbox.nextCursor).toBeNull();

    const got = asObject(await w.call('member', 'handoff_get', { handoff: sent.ref }));
    expect(got.handoff).toMatchObject({
      ref: sent.ref,
      body: 'The **draft** is in the folder.',
      myStatus: 'downloaded',
    });
    expect(got.files).toEqual([]);
    expect(got.totalBytes).toBe(0);

    expect(
      asObject(
        await w.call('member', 'handoff_set_status', { handoff: sent.ref, status: 'working' }),
      ),
    ).toMatchObject({ status: 'working' });
    expect(
      asObject(await w.call('member', 'handoff_set_status', { handoff: sent.id, status: 'done' })),
    ).toMatchObject({ status: 'done' });

    const open = asObject(await w.call('member', 'handoff_inbox')) as Page;
    expect(open.items).toEqual([]);
    const all = asObject(await w.call('member', 'handoff_inbox', { all: true })) as Page;
    expect(all.items.map((item) => item.myStatus)).toEqual(['done']);

    const mine = asObject(await w.call('owner', 'handoff_sent', { all: true })) as Page;
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]?.recipients).toMatchObject([
      { member: { id: idOf(w, 'member') }, status: 'done', nudgeCount: 0 },
    ]);
    // Everybody finished: not open any more.
    expect((asObject(await w.call('owner', 'handoff_sent')) as Page).items).toEqual([]);
  });

  it('detail: true adds the text and the file list; a recipient sees the others by name only', async () => {
    const w = await world();
    const fileId = await stage(w, 'owner', 'docs/readme.txt', textOf('hello'));
    const sent = await sendOne(w, 'owner', ['member', 'admin'], { attachments: [fileId] });

    const compact = asObject(await w.call('member', 'handoff_inbox')) as Page;
    expect(compact.items[0]).toMatchObject({ fileCount: 1 });
    expect(compact.items[0]).not.toHaveProperty('files');
    const full = asObject(await w.call('member', 'handoff_inbox', { detail: true })) as Page;
    expect(full.items[0]).toMatchObject({
      body: 'The **draft** is in the folder.',
      files: [{ id: fileId, path: 'docs/readme.txt', size: 5 }],
    });
    const other = full.items[0]?.recipients.find((entry) => entry.member.id === idOf(w, 'admin'));
    expect(other).toMatchObject({ status: null, nudgeCount: null, closedBySender: null });
    const own = full.items[0]?.recipients.find((entry) => entry.member.id === idOf(w, 'member'));
    expect(own?.status).toBe('new');
    expect(sent.ref).toBe(full.items[0]?.ref);
  });

  it('pages: limit and nextCursor walk the whole list once, and a cursor that is not ours is invalid_input', async () => {
    const w = await world();
    for (let i = 0; i < 3; i++)
      await sendOne(w, 'owner', ['member'], { released: false, title: `n${i}` });
    await w.release();

    const first = asObject(await w.call('member', 'handoff_inbox', { limit: 2 })) as Page;
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = asObject(
      await w.call('member', 'handoff_inbox', { limit: 2, cursor: first.nextCursor }),
    ) as Page;
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const seen = [...first.items, ...second.items].map((item) => item.ref);
    expect(new Set(seen).size).toBe(3);

    expect(await w.call('member', 'handoff_inbox', { cursor: 'not-a-cursor' })).toMatchObject({
      isError: true,
      data: { error: 'invalid_input' },
    });
  });

  it('handoff_sent lists one still inside its window, with its release time', async () => {
    const w = await world();
    const sent = await sendOne(w, 'owner', ['member'], { released: false });
    const mine = asObject(await w.call('owner', 'handoff_sent')) as Page;
    expect(mine.items.map((item) => item.id)).toEqual([sent.id]);
    expect(mine.items[0]).toMatchObject({ releasedAt: null });
    // The recipient sees nothing yet.
    expect((asObject(await w.call('member', 'handoff_inbox')) as Page).items).toEqual([]);
  });

  describe('privacy', () => {
    it('an owner or admin who is not a party gets not_found on get, set_status, close_for, nudge and read_file, and finds nothing in the lists', async () => {
      const w = await world();
      const fileId = await stage(w, 'member', 'a.txt', textOf('private text'));
      const sent = await sendOne(w, 'member', ['guest'], { attachments: [fileId] });
      const missing = { isError: true, data: { error: 'not_found', message: 'Not found.' } };

      for (const who of ['owner', 'admin'] as const) {
        for (const ref of [sent.ref, sent.id]) {
          const label = `${who} ${ref}`;
          expect(await w.call(who, 'handoff_get', { handoff: ref }), label).toEqual(missing);
          expect(
            await w.call(who, 'handoff_set_status', { handoff: ref, status: 'working' }),
            label,
          ).toEqual(missing);
          expect(await w.call(who, 'handoff_close_for', { handoff: ref }), label).toEqual(missing);
          expect(await w.call(who, 'handoff_nudge', { handoff: ref }), label).toEqual(missing);
        }
        expect(await w.call(who, 'handoff_read_file', { file: fileId }), who).toEqual(missing);
        expect(await w.call(who, 'handoff_read_file', { file: fileId.toUpperCase() }), who).toEqual(
          missing,
        );
        expect(asObject(await w.call(who, 'handoff_inbox', { all: true }))).toEqual({
          items: [],
          nextCursor: null,
        });
        expect(asObject(await w.call(who, 'handoff_sent', { all: true }))).toEqual({
          items: [],
          nextCursor: null,
        });
      }
      // The same answer as for a handoff and a file that do not exist.
      expect(await w.call('owner', 'handoff_get', { handoff: 'H-999999' })).toEqual(missing);
      expect(await w.call('owner', 'handoff_read_file', { file: crypto.randomUUID() })).toEqual(
        missing,
      );
      expect(await w.call('owner', 'handoff_read_file', { file: 'nope' })).toEqual(missing);
    });

    it('a recipient cannot nudge or close for others; a sender cannot set a status', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member']);
      const missing = { isError: true, data: { error: 'not_found', message: 'Not found.' } };
      expect(await w.call('member', 'handoff_nudge', { handoff: sent.ref })).toEqual(missing);
      expect(await w.call('member', 'handoff_close_for', { handoff: sent.ref })).toEqual(missing);
      expect(
        await w.call('owner', 'handoff_set_status', { handoff: sent.ref, status: 'working' }),
      ).toEqual(missing);
    });

    it('a canceled handoff is gone for its recipients, by reference and by file', async () => {
      const w = await world();
      const fileId = await stage(w, 'owner', 'a.txt', textOf('text'));
      const sent = await sendOne(w, 'owner', ['member'], { attachments: [fileId] });
      await w.call('owner', 'handoff_cancel', { handoff: sent.ref });
      expect(await w.call('member', 'handoff_get', { handoff: sent.ref })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });
      expect(await w.call('member', 'handoff_read_file', { file: fileId })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });
    });
  });

  describe('handoff_get', () => {
    it('hands out a link per file, valid as the service sets it, and marks a recipient as downloaded', async () => {
      const w = await world();
      const a = await stage(w, 'owner', 'docs/a.txt', textOf('aaa'));
      const b = await stage(w, 'owner', 'docs/b.bin', new Uint8Array(7));
      const sent = await sendOne(w, 'owner', ['member'], { attachments: [a, b] });

      const got = asObject(await w.call('member', 'handoff_get', { handoff: sent.ref }));

      expect(got.files.map((file: { path: string }) => file.path)).toEqual([
        'docs/a.txt',
        'docs/b.bin',
      ]);
      for (const file of got.files) expect(file.url).toMatch(/^https:\/\/storage\.example\.test\//);
      expect(got.totalBytes).toBe(10);
      expect(got.handoff.myStatus).toBe('downloaded');
      const rows = await w.db.orm
        .select()
        .from(handoffRecipient)
        .where(eq(handoffRecipient.handoffId, sent.id));
      expect(rows[0]?.status).toBe('downloaded');
    });

    it('handoff_get by the sender does not mark downloaded, and inside the window lists the files without links', async () => {
      const w = await world();
      const a = await stage(w, 'owner', 'docs/a.txt', textOf('aaa'));
      const sent = await sendOne(w, 'owner', ['member'], { attachments: [a], released: false });

      const early = asObject(await w.call('owner', 'handoff_get', { handoff: sent.ref }));
      expect(early.files).toEqual([{ id: a, path: 'docs/a.txt', size: 3, url: null }]);

      await w.release();
      const late = asObject(await w.call('owner', 'handoff_get', { handoff: sent.ref }));
      expect(late.files[0].url).toMatch(/^https:/);
      const rows = await w.db.orm
        .select()
        .from(handoffRecipient)
        .where(eq(handoffRecipient.handoffId, sent.id));
      expect(rows[0]?.status).toBe('new');
    });

    it('a storage that cannot sign is storage_unavailable', async () => {
      const w = await world();
      const a = await stage(w, 'owner', 'a.txt', textOf('aaa'));
      const sent = await sendOne(w, 'owner', ['member'], { attachments: [a] });
      w.storage.faults.presign = true;
      expect(await w.call('member', 'handoff_get', { handoff: sent.ref })).toMatchObject({
        isError: true,
        data: { error: 'storage_unavailable' },
      });
    });
  });

  describe('handoff_set_status', () => {
    it('keeps the service rules: no step back, a finished one can be reopened', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member']);
      const set = (status: string) =>
        w.call('member', 'handoff_set_status', { handoff: sent.ref, status });
      expect(await set('done')).toMatchObject({ isError: false, data: { status: 'done' } });
      expect(await set('downloaded')).toMatchObject({
        isError: true,
        data: { error: 'invalid_transition' },
      });
      expect(await set('working')).toMatchObject({ isError: false, data: { status: 'working' } });
    });
  });

  describe('handoff_close_for', () => {
    it('closes quietly for the named recipients: no event of a nudge, no notification, no mail', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member', 'admin']);
      const before = (await w.notifications()).length;
      await w.t.flush();
      const mailBefore = w.t.mailer.sent.length;

      const answer = await w.call('owner', 'handoff_close_for', {
        handoff: sent.ref,
        recipients: [idOf(w, 'member')],
      });

      expect(answer).toEqual({ isError: false, data: { closed: [idOf(w, 'member')] } });
      expect(await w.eventsOf('handoff.closed_for')).toHaveLength(1);
      expect((await w.notifications()).length).toBe(before);
      await w.t.flush();
      expect(w.t.mailer.sent).toHaveLength(mailBefore);
      const mine = asObject(await w.call('owner', 'handoff_sent', { all: true })) as Page;
      const byId = new Map(mine.items[0]?.recipients.map((entry) => [entry.member.id, entry]));
      expect(byId.get(idOf(w, 'member'))).toMatchObject({ status: 'done', closedBySender: true });
      expect(byId.get(idOf(w, 'admin'))).toMatchObject({ status: 'new', closedBySender: false });
      // Without names: everybody who has not finished.
      expect(await w.call('owner', 'handoff_close_for', { handoff: sent.ref })).toEqual({
        isError: false,
        data: { closed: [idOf(w, 'admin')] },
      });
    });

    it('a person who is not a recipient is the service refusal, and an unresolved one is the same refusal', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member']);
      const outsider = await w.call('owner', 'handoff_close_for', {
        handoff: sent.ref,
        recipients: [idOf(w, 'admin')],
      });
      const nobody = await w.call('owner', 'handoff_close_for', {
        handoff: sent.ref,
        recipients: [crypto.randomUUID()],
      });
      expect(outsider).toMatchObject({ isError: true, data: { error: 'invalid_recipient' } });
      expect(nobody).toEqual(outsider);
    });

    it('a handoff still inside its window is not_released', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member'], { released: false });
      expect(await w.call('owner', 'handoff_close_for', { handoff: sent.ref })).toMatchObject({
        isError: true,
        data: { error: 'not_released' },
      });
    });
  });

  describe('handoff_nudge', () => {
    const nudgeCount = async (w: HandoffWorld, handoffId: string, who: Who) => {
      const [row] = await w.db.orm
        .select()
        .from(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, handoffId),
            eq(handoffRecipient.memberId, idOf(w, who)),
          ),
        );
      return row?.nudgeCount;
    };

    it('nudge twice inside the hour: the second is refused with the seconds to wait; an hour later it works', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member']);
      const nudge = () =>
        w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: idOf(w, 'member') });

      const first = asObject(await nudge());
      expect(first.nudged).toMatchObject([{ recipientId: idOf(w, 'member'), nudgeCount: 1 }]);
      expect(first.nudged[0].nextAllowedAt).toBe(
        new Date(w.t.clock.current.getTime() + 3_600_000).toISOString(),
      );
      expect(first.skipped).toEqual([]);

      w.advance(1800);
      const second = await nudge();
      expect(second).toMatchObject({
        isError: true,
        data: { error: 'nudge_too_soon', retryAfterSeconds: 1800 },
      });
      expect(String(asObject(second).message)).toContain('1800 seconds');
      expect(await nudgeCount(w, sent.id, 'member')).toBe(1);

      w.advance(1800);
      expect(await nudge()).toMatchObject({ isError: false });
      expect(await nudgeCount(w, sent.id, 'member')).toBe(2);
      expect(await w.eventsOf('handoff.nudged')).toHaveLength(2);
    });

    it('the limit is per recipient: nudging one does not stop a nudge of another; without a name the ones too soon are skipped', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member', 'admin']);
      await w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: idOf(w, 'member') });

      const other = asObject(
        await w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: idOf(w, 'admin') }),
      );
      expect(other.nudged).toHaveLength(1);

      w.advance(60);
      const everyone = asObject(await w.call('owner', 'handoff_nudge', { handoff: sent.ref }));
      expect(everyone.nudged).toEqual([]);
      expect(everyone.skipped).toHaveLength(2);
      for (const entry of everyone.skipped) {
        expect(entry).toMatchObject({ reason: 'too_soon', retryAfterSeconds: 3540 });
      }
    });

    it('a recipient who finished is skipped as closed; a person who is not a recipient is invalid_recipient', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member']);
      await w.call('member', 'handoff_set_status', { handoff: sent.ref, status: 'done' });
      const all = asObject(await w.call('owner', 'handoff_nudge', { handoff: sent.ref }));
      expect(all.skipped).toEqual([{ recipientId: idOf(w, 'member'), reason: 'closed' }]);
      expect(
        await w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: idOf(w, 'admin') }),
      ).toMatchObject({ isError: true, data: { error: 'invalid_recipient' } });
      expect(
        await w.call('owner', 'handoff_nudge', {
          handoff: sent.ref,
          recipient: 'nobody@example.test',
        }),
      ).toMatchObject({ isError: true, data: { error: 'invalid_recipient' } });
    });

    it('two nudges at once make one', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member']);
      const results = await Promise.all([
        w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: idOf(w, 'member') }),
        w.call('owner', 'handoff_nudge', { handoff: sent.ref, recipient: idOf(w, 'member') }),
      ]);
      expect(results.filter((entry) => !entry.isError)).toHaveLength(1);
      expect(await w.eventsOf('handoff.nudged')).toHaveLength(1);
    });

    it('a handoff still inside its window is not_released', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member'], { released: false });
      expect(await w.call('owner', 'handoff_nudge', { handoff: sent.ref })).toMatchObject({
        isError: true,
        data: { error: 'not_released' },
      });
    });
  });

  describe('handoff_read_file', () => {
    it('reads a text file as data, with its path', async () => {
      const w = await world();
      const fileId = await stage(w, 'owner', 'notes/a.md', textOf('# Title\nLine'));
      await sendOne(w, 'owner', ['member'], { attachments: [fileId] });
      expect(await w.call('member', 'handoff_read_file', { file: fileId })).toEqual({
        isError: false,
        data: { path: 'notes/a.md', text: '# Title\nLine', truncated: false },
      });
    });

    it('read_file of a binary file keeps the service refusal, and so does a file over 200 KB', async () => {
      const w = await world();
      const bin = await stage(w, 'owner', 'a.bin', new Uint8Array([1, 2, 0, 3]));
      const big = await stage(w, 'owner', 'big.txt', new Uint8Array(204_801).fill(97));
      await sendOne(w, 'owner', ['member'], { attachments: [bin, big] });
      expect(await w.call('member', 'handoff_read_file', { file: bin })).toMatchObject({
        isError: true,
        data: { error: 'not_text' },
      });
      expect(await w.call('member', 'handoff_read_file', { file: big })).toMatchObject({
        isError: true,
        data: { error: 'file_too_large_to_read' },
      });
    });

    it('a file of a handoff still inside its window is not_found for its recipient', async () => {
      const w = await world();
      const fileId = await stage(w, 'owner', 'a.txt', textOf('text'));
      await sendOne(w, 'owner', ['member'], { attachments: [fileId], released: false });
      expect(await w.call('member', 'handoff_read_file', { file: fileId })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });
    });
  });

  describe('what never reaches a log', () => {
    it('no log line and no call row holds a signed link, a file name, a title or text read from a file', async () => {
      const w = await world();
      const lines: string[] = [];
      for (const channel of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        });
      }
      const fileId = await stage(w, 'owner', 'board/q4-numbers.txt', textOf('revenue figures'));
      const sent = await sendOne(w, 'owner', ['member'], {
        attachments: [fileId],
        title: 'Quarterly numbers for the board',
      });

      await w.call('member', 'handoff_get', { handoff: sent.ref });
      await w.call('member', 'handoff_read_file', { file: fileId });
      await w.call('member', 'handoff_inbox', { detail: true });
      w.storage.faults.presign = true;
      await w.call('member', 'handoff_get', { handoff: sent.ref });
      w.storage.faults.presign = false;
      w.storage.faults.readStart = true;
      await w.call('member', 'handoff_read_file', { file: fileId });
      await w.call('owner', 'handoff_nudge', { handoff: sent.ref });

      const forbidden = [
        'storage.example.test',
        'q4-numbers',
        'Quarterly numbers',
        'revenue figures',
        'two minutes',
      ];
      const logged = lines.join('\n');
      const rows = JSON.stringify(
        await w.db.orm.select().from(mcpCall).where(eq(mcpCall.workspaceId, w.f.workspaceId)),
      );
      expect(w.storage.urlsMinted.length).toBeGreaterThan(0);
      for (const secret of forbidden) {
        expect(logged, secret).not.toContain(secret);
        expect(rows, secret).not.toContain(secret);
      }
    });
  });
});
