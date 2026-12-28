import { appendFile, symlink, truncate, unlink, utimes } from 'node:fs/promises';
import { handoffAttachment } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { useSharedDatabase } from '../../../apps/server/src/test/shared-database.ts';
import { type Tree, temporaryTree } from './test/tree.ts';
import { type CompanionWorld, companionWorld, SERVER, STORAGE } from './test/world.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[companion/send.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('handoff_send with local files', () => {
  const getDb = useSharedDatabase();
  const worlds: CompanionWorld[] = [];
  const trees: Tree[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
    for (const tree of trees.splice(0)) await tree.remove();
  });

  async function setup() {
    const w = await companionWorld(getDb());
    worlds.push(w);
    const tree = await temporaryTree({
      'root/notes.txt': 'the notes',
      'root/docs/guide.md': 'the guide',
      'root/docs/.env': 'SECRET=invented',
      'outside/secret.txt': 'invented secret',
    });
    trees.push(tree);
    const companion = await w.companion('member', { roots: [tree.at('root')] });
    const send = (files: string[], more: Record<string, unknown> = {}) =>
      companion.call('handoff_send', {
        to: [w.f.members.owner.id],
        title: 'The files',
        files,
        ...more,
      });
    const uploads = () => w.sent.filter((request) => request.url.startsWith(STORAGE));
    const stored = async () => {
      const rows = await w.db.orm
        .select()
        .from(handoffAttachment)
        .where(eq(handoffAttachment.uploaderId, w.f.members.member.id));
      return rows;
    };
    /** A send that names a folder: the list first, then the same call with its value. */
    const confirmed = async (files: string[], more: Record<string, unknown> = {}) => {
      const listed = await send(files, more);
      return send(files, { ...more, files_confirm: listed.data.files_confirm });
    };
    /** Nothing left this computer and no handoff exists. */
    const nothingLeft = async () => {
      expect(uploads()).toEqual([]);
      expect(await stored()).toEqual([]);
      expect(await w.handoffRows()).toEqual([]);
    };
    return { w, tree, companion, send, confirmed, nothingLeft, uploads, stored };
  }

  it('uploads two files, then sends once, and lists what went and what stayed', async () => {
    const { w, confirmed, uploads, stored } = await setup();

    const answer = await confirmed(['notes.txt', 'docs']);

    expect(answer.isError).toBe(false);
    expect(answer.data.files).toEqual({
      sent: [
        { path: 'notes.txt', as: 'notes.txt', size: 9 },
        { path: 'docs/guide.md', as: 'docs/guide.md', size: 9 },
      ],
      leftOut: [{ path: 'docs/.env', reason: 'looks like it holds secrets' }],
    });
    expect(await w.handoffRows()).toHaveLength(1);
    const files = await stored();
    expect(files.map((file) => [file.path, file.handoffId])).toEqual(
      expect.arrayContaining([
        ['notes.txt', answer.data.handoff.id],
        ['docs/guide.md', answer.data.handoff.id],
      ]),
    );
    expect(files).toHaveLength(2);
    const texts = await Promise.all(
      files.map(async (file) =>
        new TextDecoder().decode(await w.storage.readStart(file.storageKey, 100)),
      ),
    );
    expect(texts.sort()).toEqual(['the guide', 'the notes']);
    expect(uploads()).toHaveLength(2);
  });

  describe('a folder is listed before it leaves', () => {
    const paths = (answer: { data: { listing: { files: { path: string }[] } } }) =>
      answer.data.listing.files.map((file) => file.path);

    it('the first call sends nothing and uploads nothing, and answers what would leave', async () => {
      const { send, nothingLeft, tree, companion } = await setup();

      const answer = await send(['notes.txt', 'docs']);

      expect(answer.isError).toBe(false);
      expect(answer.data).toEqual({
        message: expect.stringContaining('Nothing was sent'),
        files_confirm: expect.stringMatching(/^[0-9a-f]{64}$/),
        listing: {
          files: [
            { path: 'notes.txt', as: 'notes.txt', size: 9 },
            { path: 'docs/guide.md', as: 'docs/guide.md', size: 9 },
          ],
          leftOut: [{ path: 'docs/.env', reason: 'looks like it holds secrets' }],
          count: 2,
          totalSize: 18,
        },
      });
      expect(answer.data.message).toMatch(/wait for .*yes/);
      expect(answer.raw).not.toContain(tree.base);
      expect(answer.raw).not.toContain(companion.config.token);
      await nothingLeft();
    });

    it('a client that checks answers against the tool accepts the listing', async () => {
      const { companion, send } = await setup();
      await companion.client.listTools();
      const listed = await send(['docs']);
      expect(listed.isError).toBe(false);
      const sent = await send(['docs'], { files_confirm: listed.data.files_confirm });
      expect(sent.data.handoff.ref).toMatch(/^H-\d+$/);
    });

    it('the same call with the value sends', async () => {
      const { w, confirmed, uploads } = await setup();
      const answer = await confirmed(['docs']);
      expect(answer.isError).toBe(false);
      expect(answer.data.files.sent.map((file: { path: string }) => file.path)).toEqual([
        'docs/guide.md',
      ]);
      expect(uploads()).toHaveLength(1);
      expect(await w.handoffRows()).toHaveLength(1);
    });

    it.each([
      [
        'a file added',
        async (tree: Tree) => tree.write('root/docs/new.md', 'new'),
        ['docs/guide.md', 'docs/new.md'],
      ],
      [
        'a file whose content changed and not its size',
        async (tree: Tree) => {
          await tree.write('root/docs/guide.md', 'THE GUIDE');
          const later = new Date(Date.now() + 5000);
          await utimes(tree.at('root/docs/guide.md'), later, later);
        },
        ['docs/guide.md'],
      ],
      [
        'a file replaced by another',
        async (tree: Tree) => {
          await unlink(tree.at('root/docs/guide.md'));
          await tree.write('root/docs/other.md', 'the guide');
        },
        ['docs/other.md'],
      ],
    ])(
      'with %s between the two calls nothing is sent, and the new list comes back',
      async (_what, change, now) => {
        const { send, nothingLeft, tree } = await setup();
        const first = await send(['docs']);
        await change(tree);

        const second = await send(['docs'], { files_confirm: first.data.files_confirm });

        expect(second.isError).toBe(false);
        expect(paths(second)).toEqual(now);
        expect(second.data.files_confirm).not.toBe(first.data.files_confirm);
        await nothingLeft();
        const third = await send(['docs'], { files_confirm: second.data.files_confirm });
        expect(third.data.handoff.ref).toMatch(/^H-\d+$/);
      },
    );

    it.each(['0'.repeat(64), '', 'yes'])(
      'a value that is not the one of this list (%j) sends nothing',
      async (value) => {
        const { send, nothingLeft } = await setup();
        const answer = await send(['docs'], { files_confirm: value });
        expect(answer.data.listing.count).toBe(1);
        await nothingLeft();
      },
    );

    it('files named one by one go at once; a value that does not match them holds them back', async () => {
      const { w, send, nothingLeft } = await setup();

      const held = await send(['notes.txt'], { files_confirm: '0'.repeat(64) });
      expect(paths(held)).toEqual(['notes.txt']);
      await nothingLeft();

      const matching = await send(['notes.txt'], { files_confirm: held.data.files_confirm });
      expect(matching.data.handoff.ref).toMatch(/^H-\d+$/);
      const atOnce = await send(['notes.txt']);
      expect(atOnce.data.handoff.ref).toMatch(/^H-\d+$/);
      expect(await w.handoffRows()).toHaveLength(2);
    });

    it('a value with no files sends nothing', async () => {
      const { w, companion, nothingLeft } = await setup();
      for (const files of [undefined, []]) {
        const answer = await companion.call('handoff_send', {
          to: [w.f.members.owner.id],
          title: 'The files',
          files_confirm: '0'.repeat(64),
          ...(files ? { files } : {}),
        });
        expect(answer.isError).toBe(true);
      }
      await nothingLeft();
    });

    it('the listing does not use up an idempotency_key', async () => {
      const { w, confirmed } = await setup();

      const answer = await confirmed(['docs'], { idempotency_key: 'folder-1' });

      expect(answer.isError).toBe(false);
      expect(await w.handoffRows()).toHaveLength(1);
    });

    it('a list of 1,000 files is given whole', async () => {
      const { send, tree, nothingLeft } = await setup();
      for (let n = 0; n < 1000; n += 1) await tree.write(`root/many/f${n}.txt`, 'x');

      const answer = await send(['many']);

      expect(answer.data.listing.count).toBe(1000);
      expect(answer.data.listing.files).toHaveLength(1000);
      expect(answer.data.listing.totalSize).toBe(1000);
      await nothingLeft();
    }, 60_000);

    it('says in the tool and in the instructions to show the list and wait', async () => {
      const { companion } = await setup();
      const tool = (await companion.client.listTools()).tools.find(
        (entry) => entry.name === 'handoff_send',
      );
      expect(tool?.inputSchema.properties).toHaveProperty('files_confirm');
      expect(tool?.outputSchema?.properties).toHaveProperty('listing');
      expect(tool?.description).toMatch(/list.*wait for .*yes/s);
      expect(companion.client.getInstructions()).toMatch(/list.*wait for .*yes/s);
    });
  });

  it('gives the storage no token, follows no redirect, and answers without an upload address', async () => {
    const { send, uploads, companion } = await setup();

    const answer = await send(['notes.txt']);

    for (const request of uploads()) {
      expect(request.headers.get('authorization')).toBeNull();
      expect(request.redirect).toBe('error');
    }
    expect(uploads()).toHaveLength(1);
    expect(answer.raw).not.toContain(companion.config.token);
    expect(answer.raw).not.toContain(STORAGE);
  });

  it('a refused path uploads nothing and sends nothing', async () => {
    const { w, send, uploads, tree } = await setup();

    const answer = await send(['notes.txt', '../outside/secret.txt']);

    expect(answer.isError).toBe(true);
    expect(answer.data).toMatchObject({ error: 'companion', path: 'path 2' });
    expect(answer.raw).not.toContain(tree.base);
    expect(uploads()).toEqual([]);
    expect(await w.handoffRows()).toEqual([]);
  });

  it('a folder of 1,001 files is refused before any upload', async () => {
    const { send, tree, w } = await setup();
    for (let n = 0; n <= 1000; n += 1) await tree.write(`root/many/f${n}.txt`, 'x');
    const before = w.sent.length;

    const answer = await send(['many']);

    expect(answer.isError).toBe(true);
    expect(w.sent.length).toBe(before);
  }, 60_000);

  it('files and attachments together may not pass the limit', async () => {
    const { send, uploads } = await setup();
    const answer = await send(['notes.txt'], {
      attachments: Array.from({ length: 1000 }, (_, n) => `staged-${n}`),
    });
    expect(answer.isError).toBe(true);
    expect(uploads()).toEqual([]);
  });

  it('other arguments that are wrong are refused before any file leaves', async () => {
    const { send, uploads } = await setup();
    const answer = await send(['notes.txt'], { to: [] });
    expect(answer.isError).toBe(true);
    expect(uploads()).toEqual([]);
  });

  it('a failed upload sends nothing, and says what had already left', async () => {
    const { w, send } = await setup();
    let count = 0;
    w.hooks.around = async (request, pass) => {
      if (!request.url.startsWith(STORAGE)) return pass();
      count += 1;
      return count === 1 ? pass() : new Response('no', { status: 500 });
    };

    const answer = await send(['notes.txt', 'docs/guide.md']);

    expect(answer.isError).toBe(true);
    expect(answer.data).toMatchObject({
      path: 'docs/guide.md',
      uploaded: ['notes.txt'],
      message: expect.stringContaining('No handoff was sent'),
    });
    expect(await w.handoffRows()).toEqual([]);
  });

  it("the instance's own refusal of a file is passed on, and nothing is sent", async () => {
    const { w, send, tree, uploads } = await setup();
    // A sparse file larger than the instance allows: nothing of it is read.
    await truncate(tree.at('root/notes.txt'), 200 * 1024 * 1024);

    const answer = await send(['notes.txt']);

    expect(answer.isError).toBe(true);
    expect(answer.data.message).toContain('limit');
    expect(uploads()).toEqual([]);
    expect(await w.handoffRows()).toEqual([]);
  });

  it('a send the instance refuses is its answer, with what had already left', async () => {
    const { w, companion } = await setup();
    const answer = await companion.call('handoff_send', {
      to: ['@nobody-by-this-name'],
      title: 'The files',
      files: ['notes.txt'],
    });
    expect(answer.isError).toBe(true);
    expect(answer.data).toMatchObject({ uploaded: ['notes.txt'] });
    expect(answer.data.message).toContain('position 1');
    expect(await w.handoffRows()).toEqual([]);
  });

  it('a file that grows after it was opened is refused', async () => {
    const { w, send, tree } = await setup();
    w.hooks.around = async (request, pass) => {
      if (request.url.startsWith(STORAGE)) await appendFile(tree.at('root/notes.txt'), ' and more');
      return pass();
    };

    const answer = await send(['notes.txt']);

    expect(answer.isError).toBe(true);
    expect(answer.data.message).toContain('changed');
    expect(await w.handoffRows()).toEqual([]);
  });

  it('a file that shrinks after it was opened is refused', async () => {
    const { w, send, tree } = await setup();
    w.hooks.around = async (request, pass) => {
      if (request.url.startsWith(STORAGE)) await truncate(tree.at('root/notes.txt'), 2);
      return pass();
    };
    const answer = await send(['notes.txt']);
    expect(answer.isError).toBe(true);
    expect(await w.handoffRows()).toEqual([]);
  });

  it('a file swapped for a link after it was listed is refused', async () => {
    const { w, send, tree, uploads } = await setup();
    w.hooks.around = async (request, pass) => {
      if (
        request.url === `${SERVER}/mcp` &&
        (await request.clone().text()).includes('attachment_upload_url')
      ) {
        await unlink(tree.at('root/notes.txt'));
        await symlink(tree.at('outside/secret.txt'), tree.at('root/notes.txt'));
      }
      return pass();
    };

    const answer = await send(['notes.txt']);

    expect(answer.isError).toBe(true);
    expect(answer.data.message).toContain('changed');
    expect(uploads()).toEqual([]);
    expect(await w.handoffRows()).toEqual([]);
  });

  it('the same idempotency_key twice makes one handoff, the files uploaded once', async () => {
    const { w, send, uploads } = await setup();

    const first = await send(['notes.txt'], { idempotency_key: 'retry-1' });
    const second = await send(['notes.txt'], { idempotency_key: 'retry-1' });

    expect(second.isError).toBe(false);
    expect(second.data.handoff.id).toBe(first.data.handoff.id);
    expect(second.data.files).toEqual(first.data.files);
    expect(uploads()).toHaveLength(1);
    expect(await w.handoffRows()).toHaveLength(1);
  });

  it('a file that changed is uploaded again, and the instance refuses the used key', async () => {
    const { w, send, tree, uploads } = await setup();
    await send(['notes.txt'], { idempotency_key: 'retry-2' });
    await tree.write('root/notes.txt', 'other notes!');

    const second = await send(['notes.txt'], { idempotency_key: 'retry-2' });

    expect(second.isError).toBe(true);
    expect(uploads()).toHaveLength(2);
    expect(await w.handoffRows()).toHaveLength(1);
  });

  it('without files the call goes on as it is', async () => {
    const { w, companion, uploads } = await setup();
    const answer = await companion.call('handoff_send', {
      to: [w.f.members.owner.id],
      title: 'No files',
    });
    expect(answer.isError).toBe(false);
    expect(answer.data).not.toHaveProperty('files');
    expect(uploads()).toEqual([]);
  });

  it('with no root, says how to add one', async () => {
    const { w } = await setup();
    const { call } = await w.companion('member');
    const answer = await call('handoff_send', {
      to: [w.f.members.owner.id],
      title: 'x',
      files: ['notes.txt'],
    });
    expect(answer.data.message).toContain('--root');
  });

  it('offers files in the tool list, and in its answer', async () => {
    const { companion } = await setup();
    const tool = (await companion.client.listTools()).tools.find(
      (entry) => entry.name === 'handoff_send',
    );
    expect(tool?.inputSchema.properties).toHaveProperty('files');
    expect(tool?.inputSchema.properties).toHaveProperty('to');
    expect(tool?.outputSchema?.properties).toHaveProperty('files');
    expect(tool?.description).toContain('files');
  });
});
