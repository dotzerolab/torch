import { afterEach, describe, expect, it } from 'vitest';
import type { RemoteClient } from './remote.ts';
import { createSender } from './send.ts';
import { type Tree, temporaryTree } from './test/tree.ts';

let tree: Tree | undefined;
afterEach(async () => {
  await tree?.remove();
});

describe('an error nobody foresaw while a file is staged', () => {
  it('is not passed on: its message may hold a path or an address', async () => {
    tree = await temporaryTree({ 'a.txt': 'x' });
    const remote = {
      callTool: async () => {
        throw new Error(`EACCES: permission denied, open '${tree?.base}/elsewhere?key=abc'`);
      },
    } as unknown as RemoteClient;
    const send = createSender(remote, {
      serverUrl: 'https://tracker.example.test',
      token: 't',
      roots: [tree.base],
      saveDir: null,
      saveDirAsGiven: null,
      notes: [],
    });

    const answer = await send({ to: ['a'], title: 't', files: ['a.txt'] });

    const text = JSON.stringify(answer);
    expect(answer.isError).toBe(true);
    expect(text).toContain('No handoff was sent');
    expect(text).not.toContain(tree.base);
    expect(text).not.toContain('key=abc');
    expect(text).not.toContain('..');
  });
});
