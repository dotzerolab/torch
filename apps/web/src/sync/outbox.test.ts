import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { bindTestSession, resetIdentityForTests } from './identity.ts';
import {
  createOutbox as createOutboxOnPlatform,
  memoryStorage,
  OUTBOX_BACKOFF,
  type OutboxStorage,
  type OutboxWrite,
  outboxDatabaseName,
  WriteDropped,
} from './outbox.ts';
import { LOCAL_SCHEMA_VERSION } from './persistence.ts';
import { letGoOfDevice, runSignOut } from './sign-out.ts';
import type { TabPlatform } from './tabs.ts';

/** The tests that are not about several tabs run on a browser without Web Locks and channels. */
const noChannel = () =>
  ({ postMessage() {}, close() {}, onmessage: null }) as unknown as BroadcastChannel;
const createOutbox = (options: Parameters<typeof createOutboxOnPlatform>[0]) =>
  createOutboxOnPlatform({ platform: { locks: undefined, channel: noChannel }, ...options });

const WS = '11111111-1111-4111-8111-111111111111';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const write = (n: number, extra: Partial<OutboxWrite> = {}): OutboxWrite => ({
  workspaceId: WS,
  teamId: TEAM,
  method: 'PATCH',
  path: `/api/w/${WS}/issues/${n}`,
  body: { title: `edit ${n}` },
  idempotencyKey: `key-${n}`,
  ...extra,
});

/** A server that is offline until `goOnline()`, and the pause the outbox takes between tries. */
function network() {
  let online = false;
  const sent: OutboxWrite[] = [];
  const naps: Array<() => void> = [];
  return {
    sent,
    send: async (w: OutboxWrite) => {
      if (!online) throw new ApiError(0, 'network', 'The server could not be reached.');
      sent.push(w);
      return { txid: sent.length };
    },
    sleep: (_ms: number) => new Promise<void>((resolve) => naps.push(resolve)),
    goOnline() {
      online = true;
      for (const wake of naps.splice(0)) wake();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(() => {
  vi.unstubAllGlobals();
  resetIdentityForTests();
});

describe('outbox', () => {
  it('announces a queued write only once it is saved on the device', async () => {
    const net = network();
    const storage = memoryStorage();
    let finishSave: () => void = () => {};
    const slow = {
      ...storage,
      addMany: (workspaceId: string, items: OutboxWrite[]) =>
        new Promise<void>((resolve) => {
          finishSave = () => resolve(storage.addMany(workspaceId, items));
        }),
    };
    const box = createOutbox({ storage: slow, send: net.send, sleep: net.sleep });
    await box.resume(WS);
    const heard = vi.fn();
    box.subscribe(heard);
    void box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    expect(heard).not.toHaveBeenCalled();
    finishSave();
    await flush();
    expect(heard).toHaveBeenCalled();
  });

  it('three offline edits replay in order on reconnect', async () => {
    const net = network();
    const box = createOutbox({ storage: memoryStorage(), send: net.send, sleep: net.sleep });
    const done = [1, 2, 3].map((n) => box.enqueueWrite(write(n)));
    await flush();
    expect(box.pendingCount(WS)).toBe(3);
    expect(net.sent).toEqual([]);

    net.goOnline();
    const results = await Promise.all(done);

    expect(net.sent.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2', 'key-3']);
    expect(results.map((r) => r.txid)).toEqual([1, 2, 3]);
    expect(box.pendingCount(WS)).toBe(0);
  });

  it('same Idempotency-Key on replay', async () => {
    const calls: Array<{ key: string | null; path: string }> = [];
    let attempts = 0;
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ key: new Headers(init.headers).get('idempotency-key'), path });
      attempts += 1;
      if (attempts < 3) throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify({ txid: 9 }), { status: 200 });
    });
    const box = createOutbox({ storage: memoryStorage(), sleep: async () => {} });

    await expect(box.enqueueWrite(write(1))).resolves.toEqual({ txid: 9 });

    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.key))).toEqual(new Set(['key-1']));
  });

  it('waits with the same backoff as the shape client between tries', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const box = createOutbox({
      storage: memoryStorage(),
      send: async () => {
        attempts += 1;
        if (attempts <= 7) throw new ApiError(503, 'unavailable', 'Try again.');
        return { txid: 1 };
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await box.enqueueWrite(write(1));
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    expect(OUTBOX_BACKOFF.maxDelay).toBe(30_000);
  });

  it('4xx rolls back with message', async () => {
    const dropped: string[] = [];
    const sent: string[] = [];
    const box = createOutbox({
      storage: memoryStorage(),
      send: async (w) => {
        sent.push(w.idempotencyKey);
        if (w.idempotencyKey === 'key-1')
          throw new ApiError(422, 'invalid', 'The title is too long.');
        return { txid: 2 };
      },
      sleep: async () => {},
      onDropped: (_w, error) => dropped.push(error.message),
    });
    const first = box.enqueueWrite(write(1));
    const second = box.enqueueWrite(write(2));

    // An ApiError with the server's code, so the page can show its translated text.
    await expect(first).rejects.toBeInstanceOf(ApiError);
    await expect(first).rejects.toMatchObject({
      name: 'WriteDropped',
      code: 'invalid',
      kind: 'rejected',
      message: 'The title is too long.',
    });
    // The refusal does not block the writes behind it, and the refused one is not sent again.
    await expect(second).resolves.toEqual({ txid: 2 });
    expect(sent).toEqual(['key-1', 'key-2']);
    expect(dropped).toEqual(['The title is too long.']);
    expect(box.pendingCount(WS)).toBe(0);
  });

  it('write to a lost team is dropped', async () => {
    let calls = 0;
    const box = createOutbox({
      storage: memoryStorage(),
      send: async () => {
        calls += 1;
        throw new ApiError(404, 'not_found', 'Not found.');
      },
      sleep: async () => {},
    });
    const lost = box.enqueueWrite(write(1));
    await expect(lost).rejects.toBeInstanceOf(WriteDropped);
    await expect(lost).rejects.toMatchObject({ kind: 'lost-access', status: 404 });
    expect(calls).toBe(1);
    expect(box.pendingCount(WS)).toBe(0);
  });

  it('a write answered 403 forbidden is dropped once, never retried', async () => {
    let calls = 0;
    const sleep = vi.fn(async () => {});
    const box = createOutbox({
      storage: memoryStorage(),
      send: async () => {
        calls += 1;
        throw new ApiError(403, 'forbidden', 'Not allowed.');
      },
      sleep,
    });
    const heard: Array<{ kind: string; status: number; code: string }> = [];
    box.subscribeDropped((_w, error) => {
      heard.push({ kind: (error as WriteDropped).kind, status: error.status, code: error.code });
    });

    await expect(box.enqueueWrite(write(1))).rejects.toMatchObject({
      kind: 'lost-access',
      status: 403,
      code: 'forbidden',
    });
    await flush();

    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(heard).toEqual([{ kind: 'lost-access', status: 403, code: 'forbidden' }]);
    expect(box.pendingCount(WS)).toBe(0);
  });

  it('three writes of a person made a guest are dropped one after the other and the queue ends empty', async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    const answer = new Promise<void>((resolve) => {
      release = resolve;
    });
    const box = createOutbox({
      storage,
      // The server answers only once all three writes wait in the queue.
      send: async () => {
        await answer;
        throw new ApiError(403, 'forbidden', 'Not allowed.');
      },
      sleep: async () => {},
    });
    const counts: number[] = [];
    box.subscribeDropped(() => counts.push(box.pendingCount(WS)));
    const results = [1, 2, 3].map((n) => box.enqueueWrite(write(n)).catch((error) => error));
    await flush();
    expect(box.pendingCount(WS)).toBe(3);

    release();
    const errors = await Promise.all(results);
    await flush();

    // 2, 1, 0 left after each drop, in the order the writes were made.
    expect(counts).toEqual([2, 1, 0]);
    for (const error of errors) expect(error).toMatchObject({ kind: 'lost-access', status: 403 });
    expect(box.pendingCount(WS)).toBe(0);
    expect(storage.records.get(WS) ?? []).toEqual([]);
  });

  it('tells subscribers about a dropped write, for as long as they listen', async () => {
    const box = createOutbox({
      storage: memoryStorage(),
      send: async () => {
        throw new ApiError(422, 'invalid', 'The title is too long.');
      },
      sleep: async () => {},
    });
    const heard: string[] = [];
    const handled: boolean[] = [];
    const stop = box.subscribeDropped((_w, error, isHandled) => {
      heard.push(error.message);
      handled.push(isHandled);
    });
    await expect(box.enqueueWrite(write(1))).rejects.toBeInstanceOf(WriteDropped);
    expect(heard).toEqual(['The title is too long.']);
    // A caller was waiting on it, so the screen shows the refusal itself.
    expect(handled).toEqual([true]);
    stop();
    await expect(box.enqueueWrite(write(2))).rejects.toBeInstanceOf(WriteDropped);
    expect(heard).toHaveLength(1);
  });

  it('a write left by an earlier visit has no caller: the listener is told it is not handled', async () => {
    const storage = memoryStorage();
    await storage.add(WS, write(1));
    const box = createOutbox({
      storage,
      send: async () => {
        throw new ApiError(404, 'not_found', 'Not found.');
      },
      sleep: async () => {},
    });
    const handled: boolean[] = [];
    box.subscribeDropped((_w, _e, isHandled) => handled.push(isHandled));
    await box.resume(WS);
    await flush();
    expect(handled).toEqual([false]);
    expect(box.pendingCount(WS)).toBe(0);
  });

  it('drops the queued writes of a team the person lost, and keeps the others', async () => {
    const net = network();
    const storage = memoryStorage();
    const box = createOutbox({ storage, send: net.send, sleep: net.sleep });
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const head = box.enqueueWrite(write(1, { teamId: other }));
    const lost = box.enqueueWrite(write(2));
    const lost2 = box.enqueueWrite(write(3));
    await flush();

    await box.dropTeamWrites(WS, TEAM);

    await expect(lost).rejects.toMatchObject({ kind: 'lost-access' });
    await expect(lost2).rejects.toMatchObject({ kind: 'lost-access' });
    expect(box.pendingCount(WS)).toBe(1);
    expect(storage.records.get(WS)?.map((w) => w.idempotencyKey)).toEqual(['key-1']);
    net.goOnline();
    await expect(head).resolves.toEqual({ txid: 1 });
  });

  it('two tabs that queue while offline do not overwrite each other: every write is its own record', async () => {
    const storage = memoryStorage();
    const offline = network();
    const tabA = createOutbox({ storage, send: offline.send, sleep: offline.sleep });
    const tabB = createOutbox({ storage, send: offline.send, sleep: offline.sleep });
    await tabA.resume(WS);
    await tabB.resume(WS);
    void tabA.enqueueWrite(write(7)).catch(() => {});
    void tabB.enqueueWrite(write(8)).catch(() => {});
    await flush();

    // Both tabs closed; the person comes back: both writes are still there, and both are sent.
    const net = network();
    const reopened = createOutbox({ storage, send: net.send, sleep: net.sleep });
    await reopened.resume(WS);
    expect(reopened.pendingCount(WS)).toBe(2);
    net.goOnline();
    await flush();
    await flush();
    expect(net.sent.map((w) => w.idempotencyKey).sort()).toEqual(['key-7', 'key-8']);
  });

  it('a tab that sends or drops its own writes leaves the writes of the other tab on the device', async () => {
    const storage = memoryStorage();
    const offline = network();
    const tabA = createOutbox({ storage, send: offline.send, sleep: offline.sleep });
    await tabA.resume(WS);
    void tabA.enqueueWrite(write(7, { teamId: 'other-team' })).catch(() => {});
    await flush();

    const net = network();
    const tabB = createOutbox({ storage, send: net.send, sleep: net.sleep });
    await tabB.resume(WS);
    const mine = tabB.enqueueWrite(write(8)).catch(() => {});
    await flush();
    await tabB.dropTeamWrites(WS, TEAM);
    await mine;
    expect((await storage.load(WS)).map((w) => w.idempotencyKey)).toContain('key-7');
  });

  it('counts what the device holds, not only what this tab queued', async () => {
    const storage = memoryStorage();
    const offline = network();
    const tabA = createOutbox({ storage, send: offline.send, sleep: offline.sleep });
    const tabB = createOutbox({ storage, send: offline.send, sleep: offline.sleep });
    void tabA.enqueueWrite(write(7)).catch(() => {});
    await flush();
    expect(tabB.pendingCount(WS)).toBe(0);
    await expect(tabB.storedCount(WS)).resolves.toBe(1);
  });

  it('keeps working in memory when the device storage cannot be read or written', async () => {
    const broken: OutboxStorage = {
      load: async () => {
        throw new Error('no indexedDB');
      },
      add: async () => {
        throw new Error('quota');
      },
      addMany: async () => {
        throw new Error('quota');
      },
      remove: async () => {
        throw new Error('quota');
      },
      count: async () => {
        throw new Error('no indexedDB');
      },
      clear: async () => {},
      claim: async () => {
        throw new Error('no indexedDB');
      },
    };
    const net = network();
    const box = createOutbox({ storage: broken, send: net.send, sleep: net.sleep });
    const done = box.enqueueWrite(write(1));
    net.goOnline();
    // The write is sent, the caller is told, and a failed delete of the record does not leave it hanging.
    await expect(done).resolves.toEqual({ txid: 1 });
    expect(box.pendingCount(WS)).toBe(0);
  });

  it('settles the caller even when the record of a sent write cannot be deleted', async () => {
    const storage = memoryStorage();
    const net = network();
    net.goOnline();
    const box = createOutbox({
      storage: {
        ...storage,
        remove: async () => {
          throw new Error('blocked');
        },
      },
      send: net.send,
      sleep: net.sleep,
    });
    await expect(box.enqueueWrite(write(1))).resolves.toEqual({ txid: 1 });
  });

  it('keeps the outbox database name apart from the store schema version', () => {
    bindTestSession(WS);
    const name = outboxDatabaseName(WS);
    expect(name).toContain(WS);
    expect(name).not.toContain(`-v${LOCAL_SCHEMA_VERSION}-`);
    expect(name).toMatch(/-outbox-v1$/);
  });

  it('reload while offline keeps the queue', async () => {
    const storage = memoryStorage();
    const offline = network();
    const before = createOutbox({ storage, send: offline.send, sleep: offline.sleep });
    void before.enqueueWrite(write(1)).catch(() => {});
    void before.enqueueWrite(write(2)).catch(() => {});
    await flush();

    // The page reloads: a new outbox reads what the old one stored, in order.
    const net = network();
    const after = createOutbox({ storage, send: net.send, sleep: net.sleep });
    await after.resume(WS);
    expect(after.pendingCount(WS)).toBe(2);

    net.goOnline();
    await flush();
    await flush();
    expect(net.sent.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2']);
    expect(after.pendingCount(WS)).toBe(0);
    expect(storage.records.get(WS)).toEqual([]);
  });
});

describe('a write answered 401 (the session ended)', () => {
  /** A server whose session of the person ended: it answers 401 to every write until `signIn()`. */
  function endedSession() {
    let signedIn = false;
    const attempts: string[] = [];
    const sent: OutboxWrite[] = [];
    return {
      attempts,
      sent,
      send: async (w: OutboxWrite) => {
        attempts.push(w.idempotencyKey);
        if (!signedIn) throw new ApiError(401, 'unauthenticated', 'Sign in to continue.');
        sent.push(w);
        return { txid: sent.length };
      },
      signIn() {
        signedIn = true;
      },
    };
  }
  const keysOf = (storage: ReturnType<typeof memoryStorage>) =>
    (storage.records.get(WS) ?? []).map((record) => record.idempotencyKey);

  it('stays queued and stays in storage, and nobody is told it was dropped', async () => {
    const server = endedSession();
    const storage = memoryStorage();
    const box = createOutbox({ storage, send: server.send, sleep: async () => {} });
    const dropped = vi.fn();
    box.subscribeDropped(dropped);
    const settled = vi.fn();
    void box.enqueueWrite(write(1)).then(settled, settled);
    await flush();
    await flush();

    expect(server.attempts).toEqual(['key-1']);
    expect(box.pendingCount(WS)).toBe(1);
    expect(keysOf(storage)).toEqual(['key-1']);
    expect(dropped).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(box.needsSignIn(WS)).toBe(true);
  });

  it('tells its subscribers when sign-in becomes needed and when it no longer is, for as long as they listen', async () => {
    const server = endedSession();
    const box = createOutbox({
      storage: memoryStorage(),
      send: server.send,
      sleep: async () => {},
    });
    const heard = vi.fn();
    const stop = box.subscribeNeedsSignIn(heard);
    void box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    expect(heard).toHaveBeenCalled();
    expect(box.needsSignIn(WS)).toBe(true);
    expect(box.needsSignIn('22222222-2222-4222-8222-222222222222')).toBe(false);

    heard.mockClear();
    server.signIn();
    await box.resume(WS);
    await flush();
    expect(heard).toHaveBeenCalled();
    expect(box.needsSignIn(WS)).toBe(false);

    stop();
    heard.mockClear();
    void box.enqueueWrite(write(2)).catch(() => {});
    await flush();
    expect(heard).not.toHaveBeenCalled();
  });

  it('stops the drain: the writes behind it are not sent, the ones made later wait too, and the order is kept', async () => {
    const server = endedSession();
    const storage = memoryStorage();
    const box = createOutbox({ storage, send: server.send, sleep: async () => {} });
    for (const n of [1, 2, 3]) void box.enqueueWrite(write(n)).catch(() => {});
    await flush();
    await flush();
    expect(server.attempts).toEqual(['key-1']);

    // A write made while the sign-in is awaited is stored, counted and not sent.
    void box.enqueueWrite(write(4)).catch(() => {});
    await flush();
    await flush();
    expect(server.attempts).toEqual(['key-1']);
    expect(box.pendingCount(WS)).toBe(4);
    expect(keysOf(storage)).toEqual(['key-1', 'key-2', 'key-3', 'key-4']);
  });

  it('is not retried by any timer: ten minutes later the server was asked once', async () => {
    vi.useFakeTimers();
    try {
      const server = endedSession();
      const sleep = vi.fn((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      const box = createOutbox({ storage: memoryStorage(), send: server.send, sleep });
      void box.enqueueWrite(write(1)).catch(() => {});
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(server.attempts).toEqual(['key-1']);
      expect(sleep).not.toHaveBeenCalled();
      expect(box.pendingCount(WS)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is sent after `resume` with a good session: in order, once each, and the records are removed', async () => {
    const server = endedSession();
    const storage = memoryStorage();
    const box = createOutbox({ storage, send: server.send, sleep: async () => {} });
    const answers = [1, 2, 3].map((n) => box.enqueueWrite(write(n)));
    await flush();
    await flush();
    expect(server.sent).toEqual([]);

    server.signIn();
    await box.resume(WS);

    await expect(Promise.all(answers)).resolves.toEqual([{ txid: 1 }, { txid: 2 }, { txid: 3 }]);
    expect(server.sent.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2', 'key-3']);
    expect(server.attempts).toEqual(['key-1', 'key-1', 'key-2', 'key-3']);
    expect(box.pendingCount(WS)).toBe(0);
    expect(keysOf(storage)).toEqual([]);
    expect(box.needsSignIn(WS)).toBe(false);
  });

  it('is asked 401 again, and kept again, when `resume` runs before the person signed in', async () => {
    const server = endedSession();
    const box = createOutbox({
      storage: memoryStorage(),
      send: server.send,
      sleep: async () => {},
    });
    void box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    await flush();

    await box.resume(WS);
    await flush();

    expect(server.attempts).toEqual(['key-1', 'key-1']);
    expect(box.needsSignIn(WS)).toBe(true);
    expect(box.pendingCount(WS)).toBe(1);
  });

  it('survives a reload while blocked, and the next visit sends it after sign-in', async () => {
    const storage = memoryStorage();
    const before = endedSession();
    const first = createOutbox({ storage, send: before.send, sleep: async () => {} });
    for (const n of [1, 2]) void first.enqueueWrite(write(n)).catch(() => {});
    await flush();
    await flush();
    expect(keysOf(storage)).toEqual(['key-1', 'key-2']);

    // The page was sent to /login and the person signed in: a new page reads the device and sends what it holds.
    const after = endedSession();
    after.signIn();
    const next = createOutbox({ storage, send: after.send, sleep: async () => {} });
    await next.resume(WS);
    await flush();
    await flush();

    expect(after.sent.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2']);
    expect(next.pendingCount(WS)).toBe(0);
    expect(keysOf(storage)).toEqual([]);
  });

  it('is sent with the key it was made with, and the answer to the replay settles the caller', async () => {
    const calls: Array<{ key: string | null; status: number }> = [];
    let signedIn = false;
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      const key = new Headers(init.headers).get('idempotency-key');
      if (!signedIn) {
        calls.push({ key, status: 401 });
        return new Response(JSON.stringify({ error: 'unauthenticated', message: 'Sign in.' }), {
          status: 401,
        });
      }
      calls.push({ key, status: 200 });
      return new Response(JSON.stringify({ txid: 42 }), {
        status: 200,
        headers: { 'Idempotent-Replayed': 'true' },
      });
    });
    const box = createOutbox({ storage: memoryStorage(), sleep: async () => {} });
    const answer = box.enqueueWrite(
      write(1, {
        method: 'POST',
        path: `/api/w/${WS}/issues`,
        idempotencyKey: 'create-key-1',
      }),
    );
    await flush();
    await flush();
    signedIn = true;
    await box.resume(WS);

    await expect(answer).resolves.toEqual({ txid: 42 });
    expect(calls).toEqual([
      { key: 'create-key-1', status: 401 },
      { key: 'create-key-1', status: 200 },
    ]);
  });

  it('is left alone by a team that was lost: the 404 rule still drops the writes of that team only', async () => {
    const server = endedSession();
    const storage = memoryStorage();
    const box = createOutbox({ storage, send: server.send, sleep: async () => {} });
    void box
      .enqueueWrite(write(1, { teamId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }))
      .catch(() => {});
    void box.enqueueWrite(write(2)).catch(() => {});
    await flush();
    await flush();

    await box.dropTeamWrites(WS, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

    expect(keysOf(storage)).toEqual(['key-2']);
    expect(box.pendingCount(WS)).toBe(1);
  });

  it('is not changed for the other refusals: 403 and 404 stay lost access, 422 stays rejected, 503 keeps its backoff', async () => {
    const answers = new Map<number, 'lost-access' | 'rejected' | 'retried'>([
      [403, 'lost-access'],
      [404, 'lost-access'],
      [422, 'rejected'],
      [503, 'retried'],
    ]);
    for (const [status, outcome] of answers) {
      let calls = 0;
      const waits: number[] = [];
      const box = createOutbox({
        storage: memoryStorage(),
        send: async () => {
          calls += 1;
          if (status === 503 && calls > 1) return { txid: 1 };
          throw new ApiError(status, 'refused', 'Refused.');
        },
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      const done = box.enqueueWrite(write(1));
      if (outcome === 'retried') {
        await expect(done).resolves.toEqual({ txid: 1 });
        expect(waits).toEqual([1000]);
      } else {
        await expect(done).rejects.toMatchObject({ kind: outcome, status });
        expect(calls).toBe(1);
      }
      expect(box.needsSignIn(WS)).toBe(false);
    }
  });
});

describe('sign-out', () => {
  /** The tabs of one browser: a message posted on a channel reaches the open channels of the other tabs. */
  function tabsHub() {
    const open = new Set<{ onmessage: ((event: { data: unknown }) => void) | null }>();
    return (_name: string) => {
      const channel = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage(data: unknown) {
          for (const other of [...open]) if (other !== channel) other.onmessage?.({ data });
        },
        close() {
          open.delete(channel);
        },
      };
      open.add(channel);
      return channel as unknown as BroadcastChannel;
    };
  }

  /** A device whose outbox database can be deleted, and that notes which tab reads it again after that (an open creates it). */
  function deletableDevice() {
    const base = memoryStorage();
    const state = { deleted: false, recreatedBy: [] as string[] };
    const storageOf = (tab: string): OutboxStorage => ({
      ...base,
      load: async (id) => {
        // The read of a tab that heard the message is on its way: it opens the database a moment later.
        await flush();
        await flush();
        if (state.deleted) state.recreatedBy.push(tab);
        return base.load(id);
      },
    });
    return { storageOf, state };
  }

  it('a tab that let go of the device does not open the outbox database again after the wipe deleted it', async () => {
    const { storageOf, state } = deletableDevice();
    const channel = tabsHub();
    const platform: TabPlatform = { locks: undefined, channel };
    const signingOut = createOutbox({ storage: storageOf('signing-out'), platform });
    const other = createOutbox({ storage: storageOf('other'), platform });
    await signingOut.resume(WS);
    await other.resume(WS);

    // The other tab answers the first message of the sign-out, then the signing tab wipes and deletes.
    await letGoOfDevice({
      markSigningOut: () => {},
      closeStores: async () => {},
      closeOutbox: () => other.close(),
    });
    await runSignOut({
      workspaceIds: [WS],
      pendingCount: async () => 0,
      confirm: async () => true,
      logout: async () => {},
      wipeWorkspace: async (id) => {
        await signingOut.wipe(id);
        state.deleted = true;
      },
      navigate: () => {},
    });
    await flush();
    await flush();
    await flush();
    expect(state.recreatedBy).toEqual([]);
  });

  it('the tab that signed out does not read the device again either once it wiped', async () => {
    const { storageOf, state } = deletableDevice();
    const channel = tabsHub();
    const platform: TabPlatform = { locks: undefined, channel };
    const offline = network();
    const signingOut = createOutbox({ storage: storageOf('signing-out'), platform });
    const other = createOutbox({
      storage: storageOf('other'),
      platform,
      send: offline.send,
      sleep: offline.sleep,
    });
    await signingOut.resume(WS);
    await other.resume(WS);
    await signingOut.wipe(WS);
    state.deleted = true;
    // Another tab that is still open queues a write: the signed-out tab hears it.
    void other.enqueueWrite(write(1)).catch(() => {});
    await flush();
    await flush();
    await flush();
    expect(state.recreatedBy).not.toContain('signing-out');
  });

  const deps = (pending: number, confirm: (n: number) => Promise<boolean>) => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        workspaceIds: ['a', 'b'],
        pendingCount: async (id: string) => (id === 'a' ? pending : 0),
        confirm: async (n: number) => {
          calls.push(`confirm:${n}`);
          return confirm(n);
        },
        logout: async () => {
          calls.push('logout');
        },
        wipeWorkspace: async (id: string) => {
          calls.push(`wipe:${id}`);
        },
        navigate: () => {
          calls.push('navigate');
        },
      },
    };
  };

  it('sign-out with pending writes asks', async () => {
    const declined = deps(3, async () => false);
    await expect(runSignOut(declined.deps)).resolves.toBe('cancelled');
    // Told how many would be lost, and nothing was ended or wiped.
    expect(declined.calls).toEqual(['confirm:3']);

    const accepted = deps(3, async () => true);
    await expect(runSignOut(accepted.deps)).resolves.toBe('signed-out');
    expect(accepted.calls).toEqual(['confirm:3', 'logout', 'wipe:a', 'wipe:b', 'navigate']);
  });

  it('does not ask when nothing is waiting', async () => {
    const quiet = deps(0, async () => false);
    await expect(runSignOut(quiet.deps)).resolves.toBe('signed-out');
    expect(quiet.calls).toEqual(['logout', 'wipe:a', 'wipe:b', 'navigate']);
  });

  it('tells the other tabs first, wipes after the logout, and tells them it is over only after the wipe', async () => {
    const quiet = deps(0, async () => true);
    const calls = quiet.calls;
    await runSignOut({
      ...quiet.deps,
      announce: async () => {
        calls.push('announce');
      },
      announceDone: () => {
        calls.push('announceDone');
      },
    });
    expect(calls).toEqual(['announce', 'logout', 'wipe:a', 'wipe:b', 'announceDone', 'navigate']);
  });

  it('still wipes and tells the other tabs when the logout fails', async () => {
    const calls: string[] = [];
    await expect(
      runSignOut({
        workspaceIds: ['a'],
        pendingCount: async () => 0,
        confirm: async () => true,
        logout: async () => {
          throw new Error('offline');
        },
        wipeWorkspace: async (id) => {
          calls.push(`wipe:${id}`);
        },
        navigate: () => {
          calls.push('navigate');
        },
        announceDone: () => {
          calls.push('announceDone');
        },
      }),
    ).rejects.toThrow('offline');
    expect(calls).toEqual(['wipe:a', 'announceDone', 'navigate']);
  });

  it('wipes and leaves even when the server cannot be reached', async () => {
    const calls: string[] = [];
    await expect(
      runSignOut({
        workspaceIds: ['a'],
        pendingCount: async () => 0,
        confirm: async () => true,
        logout: async () => {
          throw new Error('offline');
        },
        wipeWorkspace: async (id) => {
          calls.push(`wipe:${id}`);
        },
        navigate: () => {
          calls.push('navigate');
        },
      }),
    ).rejects.toThrow('offline');
    expect(calls).toEqual(['wipe:a', 'navigate']);
  });
});

// ---- several tabs of one browser -----------------------------------------------------------------------------------

/** The browser the tabs share: Web Locks that go to one holder at a time, and broadcast channels. */
function fakeBrowser() {
  const holders = new Set<string>();
  const queues = new Map<string, Array<() => void>>();
  const take = (name: string, callback: (lock: unknown) => unknown) => {
    holders.add(name);
    return Promise.resolve(callback({ name })).finally(() => {
      holders.delete(name);
      queues.get(name)?.shift()?.();
    });
  };
  const locks = {
    request: (async (name: string, a: unknown, b?: unknown) => {
      const options = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean };
      const callback = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown;
      if (!holders.has(name)) return take(name, callback);
      if (options.ifAvailable) return callback(null);
      return new Promise((resolve, reject) => {
        queues.set(name, [
          ...(queues.get(name) ?? []),
          () => take(name, callback).then(resolve, reject),
        ]);
      });
    }) as unknown as LockManager['request'],
    query: async () => ({ held: [...holders].map((name) => ({ name })), pending: [] }),
  };
  const channels = new Map<string, Set<{ onmessage: ((event: MessageEvent) => void) | null }>>();
  const channel = (name: string) => {
    const mine: { onmessage: ((event: MessageEvent) => void) | null } = { onmessage: null };
    channels.set(name, (channels.get(name) ?? new Set()).add(mine));
    return {
      postMessage: (data: unknown) => {
        for (const other of channels.get(name) ?? []) {
          if (other !== mine) queueMicrotask(() => other.onmessage?.({ data } as MessageEvent));
        }
      },
      set onmessage(listener: ((event: MessageEvent) => void) | null) {
        mine.onmessage = listener;
      },
      close: () => channels.get(name)?.delete(mine),
    } as unknown as BroadcastChannel;
  };
  const platform: TabPlatform = { locks, channel };
  return { platform, holders };
}

/** One shared device: a store, one browser, and a network the tabs send through. */
function device() {
  const browser = fakeBrowser();
  const storage = memoryStorage();
  const sent: Array<{ by: string; key: string }> = [];
  const naps: Array<() => void> = [];
  let online = false;
  const tab = (tabId: string) =>
    createOutboxOnPlatform({
      storage,
      tabId,
      platform: browser.platform,
      send: async (w) => {
        if (!online) throw new ApiError(0, 'network', 'The server could not be reached.');
        sent.push({ by: tabId, key: w.idempotencyKey });
        return { txid: sent.length };
      },
      sleep: () => new Promise<void>((resolve) => naps.push(resolve)),
    });
  return {
    storage,
    sent,
    tab,
    goOnline() {
      online = true;
      for (const wake of naps.splice(0)) wake();
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await flush();
};

describe('outbox across tabs', () => {
  it('two tabs hydrate the same record, one send', async () => {
    const d = device();
    // A record of a tab that is gone: no lock is held for its id.
    await d.storage.add(WS, write(1), 'closed-tab');
    const a = d.tab('A');
    const b = d.tab('B');
    await Promise.all([a.resume(WS), b.resume(WS)]);
    d.goOnline();
    await settle();
    expect(d.sent.map((entry) => entry.key)).toEqual(['key-1']);
    expect(d.storage.records.get(WS)).toEqual([]);
  });

  it('a record whose tab is still open is left to that tab', async () => {
    const d = device();
    const a = d.tab('A');
    void a.enqueueWrite(write(1)).catch(() => {});
    await settle();
    const b = d.tab('B');
    await b.resume(WS);
    d.goOnline();
    await settle();
    expect(d.sent).toEqual([{ by: 'A', key: 'key-1' }]);
  });

  it('owner closes, survivor sends the rest in order', async () => {
    const d = device();
    const a = d.tab('A');
    for (const n of [1, 2, 3]) void a.enqueueWrite(write(n)).catch(() => {});
    await settle();
    const b = d.tab('B');
    await b.resume(WS);
    // B sees A's three writes and waits: nothing of A is B's while A is open.
    expect(d.storage.records.get(WS)?.length).toBe(3);

    a.close();
    d.goOnline();
    await settle();
    expect(d.sent).toEqual([
      { by: 'B', key: 'key-1' },
      { by: 'B', key: 'key-2' },
      { by: 'B', key: 'key-3' },
    ]);
    expect(d.storage.records.get(WS)).toEqual([]);
    expect(b.pendingCount(WS)).toBe(0);
  });

  it('count is device-wide', async () => {
    const d = device();
    const a = d.tab('A');
    const b = d.tab('B');
    await Promise.all([a.resume(WS), b.resume(WS)]);
    const heard = vi.fn();
    b.subscribe(heard);
    void a.enqueueWrite(write(1)).catch(() => {});
    void a.enqueueWrite(write(2)).catch(() => {});
    await settle();
    expect(a.pendingCount(WS)).toBe(2);
    expect(b.pendingCount(WS)).toBe(2);
    expect(heard).toHaveBeenCalled();

    d.goOnline();
    await settle();
    expect(a.pendingCount(WS)).toBe(0);
    expect(b.pendingCount(WS)).toBe(0);
  });

  it("pendingWrites lists the other tab's create, with what the temporary row shows", async () => {
    const d = device();
    const a = d.tab('A');
    const b = d.tab('B');
    await b.resume(WS);
    const draft = { title: 'Offline issue', teamId: TEAM } as never;
    void a
      .enqueueWrite(write(1, { meta: { kind: 'issue.create', teamId: TEAM, draft } }))
      .catch(() => {});
    void a.enqueueWrite(write(2)).catch(() => {});
    await settle();
    const pending = await b.pendingWrites(WS);
    expect(pending.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2']);
    expect(pending[0]?.meta).toEqual({ kind: 'issue.create', teamId: TEAM, draft });
    // The owner is the outbox's business, not the screens'.
    expect(pending[0]).not.toHaveProperty('owner');
  });

  it('a claim by the tab that does not own the record fails', async () => {
    const storage = memoryStorage();
    await storage.add(WS, write(1), 'A');
    await expect(storage.claim(WS, 'key-1', 'B', 'someone-else')).resolves.toBe(false);
    await expect(storage.claim(WS, 'key-1', 'B', 'A')).resolves.toBe(true);
    await expect(storage.claim(WS, 'key-1', 'C', 'A')).resolves.toBe(false);
    await expect(storage.claim(WS, 'missing', 'C', 'A')).resolves.toBe(false);
  });

  it('without Web Locks a tab sends what it finds on the device, as before', async () => {
    const storage = memoryStorage();
    const offline = network();
    const before = createOutbox({ storage, tabId: 'A', send: offline.send, sleep: offline.sleep });
    void before.enqueueWrite(write(1)).catch(() => {});
    await flush();
    const net = network();
    const after = createOutbox({
      storage,
      tabId: 'B',
      platform: { locks: undefined, channel: () => new BroadcastChannel('x') },
      send: net.send,
      sleep: net.sleep,
    });
    await after.resume(WS);
    net.goOnline();
    await settle();
    expect(net.sent.map((w) => w.idempotencyKey)).toEqual(['key-1']);
  });
});

// ---- saving a burst of writes ----------------------------------------------------------------------------------------

type GatedStorage = OutboxStorage & {
  addMany(workspaceId: string, writes: OutboxWrite[], owner?: string): Promise<void>;
};

/**
 * A device whose saves finish only when told to. A save writes its records the moment it starts (like an IndexedDB
 * transaction that has been created, so the stored order is the order the saves started in) and commits, that is
 * resolves, on `release(index)`; `index` counts the saves in the order they started, and a release that comes before
 * its save started is remembered. `failing` lists the saves that reject instead, and then write nothing.
 */
function gatedStorage(options: { failing?: number[] } = {}) {
  const inner = memoryStorage();
  const calls: string[][] = [];
  const open = new Map<number, () => void>();
  const released = new Set<number>();
  const save = (workspaceId: string, writes: OutboxWrite[], owner?: string) => {
    const index = calls.length;
    calls.push(writes.map((item) => item.idempotencyKey));
    const fails = options.failing?.includes(index) ?? false;
    if (!fails) for (const item of writes) void inner.add(workspaceId, item, owner);
    return new Promise<void>((resolve, reject) => {
      const finish = () => (fails ? reject(new Error('quota')) : resolve());
      if (released.has(index)) finish();
      else open.set(index, finish);
    });
  };
  const storage: GatedStorage = {
    ...inner,
    add: (workspaceId, item, owner) => save(workspaceId, [item], owner),
    addMany: save,
  };
  return {
    storage,
    /** The same device without the gate: what another tab of the browser reads and writes. */
    inner,
    records: inner.records,
    calls,
    release(index: number) {
      released.add(index);
      open.get(index)?.();
      open.delete(index);
    },
  };
}

describe('outbox saves', () => {
  /** Three writes made in a row: the first save starts at once, the other two arrive while it runs. */
  async function threeWrites(saves: ReturnType<typeof gatedStorage>) {
    const net = network();
    const box = createOutbox({ storage: saves.storage, send: net.send, sleep: net.sleep });
    await box.resume(WS);
    const first = box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    const others = [2, 3].map((n) => box.enqueueWrite(write(n)).catch(() => {}));
    await flush();
    return { net, box, answers: [first, ...others] };
  }

  it('saves the writes that arrive during a save as one batch, not one save each', async () => {
    const saves = gatedStorage();
    const { box } = await threeWrites(saves);
    expect(saves.calls).toEqual([['key-1']]);
    expect(box.pendingCount(WS)).toBe(0);

    saves.release(0);
    await flush();
    expect(saves.calls).toEqual([['key-1'], ['key-2', 'key-3']]);
    expect(box.pendingCount(WS)).toBe(1);

    saves.release(1);
    await flush();
    expect(box.pendingCount(WS)).toBe(3);
  });

  it('counts and sends in the order the writes were made, across batches', async () => {
    const saves = gatedStorage();
    const { net, box } = await threeWrites(saves);
    for (const index of [0, 1, 2]) {
      saves.release(index);
      await flush();
    }
    expect(box.pendingCount(WS)).toBe(3);
    net.goOnline();
    await settle();
    expect(net.sent.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2', 'key-3']);
    expect(saves.records.get(WS)).toEqual([]);
  });

  it('a batch that cannot be saved still goes out from memory, in order', async () => {
    const saves = gatedStorage({ failing: [1] });
    const { net, box } = await threeWrites(saves);
    for (const index of [0, 1, 2]) {
      saves.release(index);
      await flush();
    }
    expect(box.pendingCount(WS)).toBe(3);
    net.goOnline();
    await settle();
    expect(net.sent.map((w) => w.idempotencyKey)).toEqual(['key-1', 'key-2', 'key-3']);
  });

  it('a burst made in one go is one save, in order', async () => {
    const saves = gatedStorage();
    const net = network();
    const box = createOutbox({ storage: saves.storage, send: net.send, sleep: net.sleep });
    await box.resume(WS);
    const numbers = Array.from({ length: 200 }, (_, index) => index + 1);
    for (const n of numbers) void box.enqueueWrite(write(n)).catch(() => {});
    await flush();
    expect(saves.calls).toEqual([numbers.map((n) => `key-${n}`)]);

    saves.release(0);
    await flush();
    expect(box.pendingCount(WS)).toBe(200);
    expect(saves.records.get(WS)?.map((item) => item.idempotencyKey)).toEqual(
      numbers.map((n) => `key-${n}`),
    );
  });

  it('a write made after a save failed is saved again, not swallowed', async () => {
    const saves = gatedStorage({ failing: [0] });
    const net = network();
    const box = createOutbox({ storage: saves.storage, send: net.send, sleep: net.sleep });
    await box.resume(WS);
    void box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    saves.release(0);
    await flush();

    void box.enqueueWrite(write(2)).catch(() => {});
    await flush();
    expect(saves.calls).toEqual([['key-1'], ['key-2']]);
    saves.release(1);
    await flush();
    expect(box.pendingCount(WS)).toBe(2);
    expect(saves.records.get(WS)?.map((item) => item.idempotencyKey)).toEqual(['key-2']);
  });

  it('stores the writes of a batch after what is already there, in array order', async () => {
    const storage = memoryStorage();
    await storage.add(WS, write(1), 'A');
    await storage.addMany(WS, [write(3), write(2)], 'A');
    expect((await storage.load(WS)).map((item) => item.idempotencyKey)).toEqual([
      'key-1',
      'key-3',
      'key-2',
    ]);
  });

  it('a write that is waiting for its save is unsaved, not waiting', async () => {
    const saves = gatedStorage();
    const { box } = await threeWrites(saves);
    expect(box.unsavedCount()).toBe(3);
    expect(box.pendingCount(WS)).toBe(0);

    saves.release(0);
    await flush();
    expect(box.unsavedCount()).toBe(2);
    expect(box.pendingCount(WS)).toBe(1);

    saves.release(1);
    await flush();
    expect(box.unsavedCount()).toBe(0);
    expect(box.pendingCount(WS)).toBe(3);
  });

  it('tells its subscribers each time the number of unsaved writes changes, until they stop listening', async () => {
    const saves = gatedStorage();
    const net = network();
    const box = createOutbox({ storage: saves.storage, send: net.send, sleep: net.sleep });
    await box.resume(WS);
    const seen: number[] = [];
    const stop = box.subscribeUnsaved(() => seen.push(box.unsavedCount()));
    void box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    void box.enqueueWrite(write(2)).catch(() => {});
    void box.enqueueWrite(write(3)).catch(() => {});
    await flush();
    saves.release(0);
    await flush();
    saves.release(1);
    await flush();
    expect(seen).toEqual([1, 2, 3, 2, 0]);

    stop();
    saves.release(2);
    void box.enqueueWrite(write(4)).catch(() => {});
    await flush();
    expect(seen).toEqual([1, 2, 3, 2, 0]);
  });

  it('a save that fails still ends the wait: the writes go out from memory', async () => {
    const saves = gatedStorage({ failing: [0] });
    const { box } = await threeWrites(saves);
    for (const index of [0, 1]) {
      saves.release(index);
      await flush();
    }
    expect(box.unsavedCount()).toBe(0);
  });

  describe('a write made before the device read ends', () => {
    /** An outbox whose first read of the device waits for `openDevice()`: the page has just opened. */
    function coldStart() {
      const saves = gatedStorage();
      let openDevice!: () => void;
      const reading = new Promise<void>((resolve) => {
        openDevice = resolve;
      });
      const storage: GatedStorage = {
        ...saves.storage,
        load: async (id) => {
          await reading;
          return saves.storage.load(id);
        },
      };
      const net = network();
      const box = createOutbox({ storage, send: net.send, sleep: net.sleep });
      return { saves, box, openDevice };
    }

    it('is unsaved from the call on, so leaving then asks too', async () => {
      const { saves, box, openDevice } = coldStart();
      void box.enqueueWrite(write(1)).catch(() => {});
      expect(box.unsavedCount()).toBe(1);
      await flush();
      expect(saves.calls).toEqual([]);

      openDevice();
      await flush();
      expect(saves.calls).toEqual([['key-1']]);
      expect(box.unsavedCount()).toBe(1);
      saves.release(0);
      await flush();
      expect(box.unsavedCount()).toBe(0);
    });

    it('is not unsaved any more once the person signed out meanwhile', async () => {
      const { saves, box, openDevice } = coldStart();
      void box.enqueueWrite(write(1)).catch(() => {});
      expect(box.unsavedCount()).toBe(1);

      await box.wipe(WS);
      openDevice();
      await flush();
      expect(saves.calls).toEqual([]);
      expect(box.unsavedCount()).toBe(0);
    });
  });

  it('a write whose device read fails is not left counted as unsaved', async () => {
    const saves = gatedStorage();
    const storage: GatedStorage = {
      ...saves.storage,
      load: () => {
        throw new Error('no indexedDB');
      },
    };
    const net = network();
    const box = createOutbox({ storage, send: net.send, sleep: net.sleep });
    await expect(box.enqueueWrite(write(1))).rejects.toThrow('no indexedDB');
    expect(box.unsavedCount()).toBe(0);
  });

  it('an unsaved listener that throws does not stop the next write from being saved and queued', async () => {
    const saves = gatedStorage();
    const net = network();
    const box = createOutbox({ storage: saves.storage, send: net.send, sleep: net.sleep });
    await box.resume(WS);
    const failure = vi.spyOn(console, 'error').mockImplementation(() => {});
    let thrown = false;
    box.subscribeUnsaved(() => {
      // Once, when the first write has been saved and the count falls back to 0.
      if (box.unsavedCount() === 0 && !thrown) {
        thrown = true;
        throw new Error('listener failed');
      }
    });
    void box.enqueueWrite(write(1)).catch(() => {});
    await flush();
    saves.release(0);
    await flush();
    expect(thrown).toBe(true);
    expect(box.pendingCount(WS)).toBe(1);

    void box.enqueueWrite(write(2)).catch(() => {});
    await flush();
    expect(saves.calls).toEqual([['key-1'], ['key-2']]);
    saves.release(1);
    await flush();
    expect(box.pendingCount(WS)).toBe(2);
    expect(box.unsavedCount()).toBe(0);
    failure.mockRestore();
  });

  it('writes that were waiting for a save when the person signed out are not unsaved any more', async () => {
    const saves = gatedStorage();
    const { box } = await threeWrites(saves);
    expect(box.unsavedCount()).toBe(3);
    await box.wipe(WS);
    expect(box.unsavedCount()).toBe(1);
    saves.release(0);
    await flush();
    expect(box.unsavedCount()).toBe(0);
  });

  it('a save that commits after the workspace was wiped does not queue its writes again', async () => {
    const saves = gatedStorage();
    const { net, box } = await threeWrites(saves);
    expect(saves.calls).toEqual([['key-1']]);

    // The person signs out while the first save runs and two more writes wait for it.
    await box.wipe(WS);
    saves.release(0);
    await settle();

    expect(saves.calls).toEqual([['key-1']]);
    expect(box.pendingCount(WS)).toBe(0);
    net.goOnline();
    await settle();
    expect(net.sent).toEqual([]);
  });

  it('a queue read while a save finishes neither sends the write twice nor loses its answer', async () => {
    const saves = gatedStorage();
    const browser = fakeBrowser();
    const sent: string[] = [];
    let online = false;
    const naps: Array<() => void> = [];
    const tab = (tabId: string, storage: OutboxStorage) =>
      createOutboxOnPlatform({
        storage,
        tabId,
        platform: browser.platform,
        send: async (item) => {
          if (!online) throw new ApiError(0, 'network', 'The server could not be reached.');
          sent.push(item.idempotencyKey);
          return { txid: sent.length };
        },
        sleep: () => new Promise<void>((resolve) => naps.push(resolve)),
      });
    // Tab A saves through the gated device; tab B uses the same records without the gate.
    const tabA = tab('A', saves.storage);
    const tabB = tab('B', saves.inner);
    await tabB.resume(WS);
    const answer = tabA.enqueueWrite(write(1));
    await settle();
    expect(saves.calls).toEqual([['key-1']]);

    // Tab B queues a write: tab A is told, and reads the device while its own save has not finished.
    void tabB.enqueueWrite(write(2)).catch(() => {});
    await settle();
    saves.release(0);
    await settle();

    online = true;
    for (const wake of naps.splice(0)) wake();
    await settle();
    expect(sent.filter((key) => key === 'key-1')).toHaveLength(1);
    await expect(answer).resolves.toEqual({ txid: expect.any(Number) });
  });
});
