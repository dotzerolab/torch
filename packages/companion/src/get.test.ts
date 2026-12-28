import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useSharedDatabase } from '../../../apps/server/src/test/shared-database.ts';
import { type Tree, temporaryTree } from './test/tree.ts';
import { type CompanionWorld, companionWorld, SERVER, STORAGE } from './test/world.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[companion/get.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('handoff_get into a folder', () => {
  const getDb = useSharedDatabase();
  const worlds: CompanionWorld[] = [];
  const trees: Tree[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
    for (const tree of trees.splice(0)) await tree.remove();
  });

  /** The owner's companion sends a folder to the member, and the 60-second window closes. */
  async function setup() {
    const w = await companionWorld(getDb());
    worlds.push(w);
    const tree = await temporaryTree({
      'from/work/readme.md': 'read me',
      'from/work/src/main.ts': 'const a = 1;',
    });
    trees.push(tree);
    const into = await tree.folder('into');
    const sender = await w.companion('owner', { roots: [tree.at('from')] });
    const call = {
      to: [w.f.members.member.id],
      title: 'The work',
      body: 'Look at the **folder**.',
      files: ['work'],
    };
    // A folder is listed first; the same call with the value of the list sends it.
    const listed = await sender.call('handoff_send', call);
    const sent = await sender.call('handoff_send', {
      ...call,
      files_confirm: listed.data.files_confirm,
    });
    expect(sent.isError).toBe(false);
    await w.release();
    const receiver = await w.companion('member', { saveDir: into, saveDirAsGiven: into });
    const ref = sent.data.handoff.ref as string;
    w.sent.length = 0;
    const get = (more: Record<string, unknown> = {}) =>
      receiver.call('handoff_get', { handoff: ref, ...more });
    return { w, tree, into, ref, get, receiver };
  }

  it('saves the text and the files into a new folder named after the handoff', async () => {
    const { into, ref, get, w, receiver } = await setup();

    const answer = await get({ save_to: '' });

    expect(answer.isError).toBe(false);
    expect(await readFile(join(into, ref, 'handoff.md'), 'utf8')).toBe('Look at the **folder**.\n');
    expect(await readFile(join(into, ref, 'work', 'readme.md'), 'utf8')).toBe('read me');
    expect(await readFile(join(into, ref, 'work', 'src', 'main.ts'), 'utf8')).toBe('const a = 1;');
    expect(answer.data.saved).toEqual({
      folder: ref,
      saved: ['handoff.md', 'work/readme.md', 'work/src/main.ts'],
      renamed: [],
      skipped: [],
      failed: [],
    });
    expect(answer.data.files.map((file: { url: unknown }) => file.url)).toEqual([null, null]);
    expect(answer.raw).not.toContain(STORAGE);
    expect(answer.raw).not.toContain(receiver.config.token);
    for (const request of w.sent.filter((one) => one.url.startsWith(STORAGE))) {
      expect(request.headers.get('authorization')).toBeNull();
      expect(request.redirect).toBe('error');
    }
  });

  it('saves into the folder asked for', async () => {
    const { into, get } = await setup();
    const answer = await get({ save_to: 'a/b' });
    expect(answer.data.saved.folder).toBe('a/b');
    expect((await readdir(join(into, 'a', 'b'))).sort()).toEqual(['handoff.md', 'work']);
  });

  it('without save_to the answer is the instance’s, and nothing is written', async () => {
    const { into, get, ref, w } = await setup();
    const answer = await get();
    const direct = await w.call('member', 'handoff_get', { handoff: ref });
    expect(Object.keys(answer.data).sort()).toEqual(Object.keys(direct.data as object).sort());
    expect(answer.data.files[0].url).toContain(STORAGE);
    expect(await readdir(into)).toEqual([]);
  });

  it('a save_to that leaves the save folder is refused before the instance is asked', async () => {
    const { into, get, w } = await setup();
    for (const saveTo of ['../out', '.git/x', '.tool']) {
      const answer = await get({ save_to: saveTo });
      expect(answer.isError).toBe(true);
      expect(answer.raw).not.toContain(into);
    }
    expect(w.sent).toEqual([]);
  });

  it('a folder that is not empty is refused and left as it is', async () => {
    const { into, ref, get, tree } = await setup();
    await tree.write(`into/${ref}/mine.txt`, 'mine');

    const answer = await get({ save_to: '' });

    expect(answer.isError).toBe(true);
    expect(answer.data.message).toContain('not empty');
    expect(await readdir(join(into, ref))).toEqual(['mine.txt']);
  });

  it('with no save folder, says how to set one', async () => {
    const { w, ref } = await setup();
    const { call } = await w.companion('member');
    const answer = await call('handoff_get', { handoff: ref, save_to: '' });
    expect(answer.data.message).toContain('--save-dir');
  });

  it("the instance's refusal is its answer, and nothing is written", async () => {
    const { into, receiver } = await setup();
    const answer = await receiver.call('handoff_get', { handoff: 'H-999999', save_to: '' });
    expect(answer.isError).toBe(true);
    expect(answer.data).toMatchObject({ error: 'not_found' });
    expect(await readdir(into)).toEqual([]);
  });

  it('a download that fails is reported, and the rest is saved', async () => {
    const { into, ref, get, w } = await setup();
    let n = 0;
    w.hooks.around = async (request, pass) => {
      if (!request.url.startsWith(STORAGE)) return pass();
      n += 1;
      return n === 1 ? new Response('no', { status: 403 }) : pass();
    };
    const answer = await get({ save_to: '' });
    expect(answer.isError).toBe(false);
    expect(answer.data.saved.failed).toEqual([
      { path: 'work/readme.md', reason: expect.stringContaining('403') },
    ]);
    expect(await readdir(join(into, ref, 'work'))).toEqual(['src']);
    expect(w.sent.some((one) => one.url === `${SERVER}/mcp`)).toBe(true);
  });

  it('offers save_to in the tool list, and what was saved in the answer', async () => {
    const { receiver } = await setup();
    const tool = (await receiver.client.listTools()).tools.find(
      (entry) => entry.name === 'handoff_get',
    );
    expect(tool?.inputSchema.properties).toHaveProperty('save_to');
    expect(tool?.inputSchema.properties).toHaveProperty('handoff');
    expect(tool?.outputSchema?.properties).toHaveProperty('saved');
  });
});
