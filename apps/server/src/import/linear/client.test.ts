import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { smallWorld } from '../../test/linear/fixtures.ts';
import {
  type FakeLinear,
  type Fault,
  type Faults,
  startFakeLinear,
} from '../../test/linear/server.ts';
import { LINEAR_HTTP } from '../phase.ts';
import {
  type ClientEvent,
  createLinearClient,
  type LinearClientOptions,
  LinearError,
} from './client.ts';

const NOW = 1_700_000_000_000;

let fake: FakeLinear;
let faults: Faults;
let slept: number[];
let clock: number;
let events: ClientEvent[];

beforeEach(async () => {
  slept = [];
  events = [];
  clock = NOW;
  faults = { now: () => clock };
  fake = await startFakeLinear(smallWorld(), faults);
});
afterEach(async () => {
  await fake.stop();
});

function client(over: Partial<LinearClientOptions> = {}, key = fake.keys.owner) {
  return createLinearClient({
    http: fake.http,
    key,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    log: (event) => events.push(event),
    requestTimeoutMs: 2_000,
    ...over,
  });
}

const ISSUES = { teamId: 'team-eng' };
const failure = async (promise: Promise<unknown>): Promise<LinearError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LinearError) return error;
    throw error;
  }
  throw new Error('expected a LinearError');
};

describe('createLinearClient', () => {
  it('sends the bare key, no Bearer', async () => {
    const c = client();
    await c.run('viewer', {});
    const [request] = fake.requests;
    expect(request?.headers.authorization).toBe(fake.keys.owner);
    expect(request?.headers.authorization).not.toMatch(/bearer/i);
    expect(request?.method).toBe('POST');
    expect(request?.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(request?.body ?? '{}').query).toMatch(/^query /);
  });

  it('reads a page and gives the next cursor', async () => {
    const c = client();
    const first = await c.run('issues', { first: 10 }, ISSUES);
    expect(first.items).toHaveLength(10);
    expect(first.hasNextPage).toBe(true);
    const second = await c.run('issues', { first: 10, after: first.endCursor }, ISSUES);
    expect(second.items[0]?.externalId).not.toBe(first.items[0]?.externalId);
    expect(second.items).toHaveLength(10);
  });

  it('uses the page size of the query unless told otherwise', async () => {
    const c = client();
    await c.run('users', {});
    expect(fake.requests[0]?.variables.first).toBe(100);
    await c.run('users', { first: 5 });
    expect(fake.requests[1]?.variables.first).toBe(5);
  });

  describe('limits', () => {
    it('429 waits Retry-After, then goes on', async () => {
      faults.intercept = (r) => (r.n === 1 ? { rateLimited: { retryAfter: 7 } } : undefined);
      const c = client();
      const page = await c.run('users', {});
      expect(page.items.length).toBeGreaterThan(0);
      expect(slept).toEqual([7_000]);
      expect(fake.requests).toHaveLength(2);
    });

    it('waits 60 seconds when Retry-After is missing, not a number, or more than an hour', async () => {
      for (const retryAfter of [undefined, 'soon', 3_601, 0, -4]) {
        slept.length = 0;
        faults.intercept = (r) => (r.n % 2 === 1 ? { rateLimited: { retryAfter } } : undefined);
        await client().run('users', {});
        expect(slept, String(retryAfter)).toEqual([60_000]);
        fake.requests.length = 0;
      }
      slept.length = 0;
      faults.intercept = (r) =>
        r.n % 2 === 1 ? { rateLimited: { retryAfter: 3_600 } } : undefined;
      fake.requests.length = 0;
      await client().run('users', {});
      expect(slept).toEqual([3_600_000]);
    });

    it('takes RATELIMITED in the body for a limit, whatever the status', async () => {
      const body = JSON.stringify({
        errors: [{ message: 'slow down', extensions: { code: 'RATELIMITED' } }],
      });
      faults.intercept = (r) =>
        r.n === 1 ? { status: 400, body, headers: { 'retry-after': '3' } } : undefined;
      await client().run('users', {});
      expect(slept).toEqual([3_000]);
    });

    it('gives up after five limits in a row', async () => {
      faults.intercept = () => ({ rateLimited: { retryAfter: 1 } });
      const error = await failure(client().run('users', {}));
      expect(error.code).toBe('rate_limited');
      expect(slept).toEqual([1_000, 1_000, 1_000, 1_000]);
      expect(fake.requests).toHaveLength(5);
    });

    it('slows down at the reserve', async () => {
      faults.intercept = (r) =>
        r.n === 1
          ? { quota: { requestsRemaining: 99, complexityRemaining: 2_000_000, resetInMs: 5_000 } }
          : undefined;
      const c = client();
      await c.run('users', {});
      expect(c.quota).toEqual({ requests: 99, points: 2_000_000 });
      expect(slept).toEqual([]);
      await c.run('users', {});
      expect(slept).toEqual([5_000]);
      expect(fake.requests).toHaveLength(2);
    });

    it('slows down when the points are short, too, and not before the reserve is reached', async () => {
      faults.intercept = (r) =>
        r.n === 1
          ? { quota: { requestsRemaining: 100, complexityRemaining: 50_000, resetInMs: 9_000 } }
          : r.n === 2
            ? { quota: { requestsRemaining: 2_000, complexityRemaining: 49_999, resetInMs: 4_000 } }
            : undefined;
      const c = client();
      await c.run('users', {});
      await c.run('users', {});
      expect(slept).toEqual([]);
      await c.run('users', {});
      expect(slept).toEqual([4_000]);
    });

    it('does not wait when the reset time has passed, and never more than an hour', async () => {
      faults.intercept = (r) =>
        r.n === 1
          ? { quota: { requestsRemaining: 0, resetInMs: -5_000 } }
          : r.n === 2
            ? { quota: { requestsRemaining: 0, resetInMs: 90_000_000 } }
            : undefined;
      const c = client();
      await c.run('users', {});
      await c.run('users', {});
      await c.run('users', {});
      expect(slept).toEqual([3_600_000]);
    });

    it('tells whoever listens when it is waiting, and when it stops', async () => {
      const waits: (Date | null)[] = [];
      faults.intercept = (r) => (r.n === 1 ? { rateLimited: { retryAfter: 10 } } : undefined);
      await client({ onWait: (until) => void waits.push(until) }).run('users', {});
      expect(waits).toEqual([new Date(NOW + 10_000), null]);
    });

    it('asks for a smaller page when a query is too complex, down to ten, and remembers it', async () => {
      const refusal = JSON.stringify({
        errors: [{ message: 'too complex', extensions: { code: 'QUERY_TOO_COMPLEX' } }],
      });
      faults.intercept = (r) => (r.n <= 2 ? { status: 400, body: refusal } : undefined);
      const c = client();
      const page = await c.run('issueComments', { first: 100 }, ISSUES);
      expect(fake.requests.map((r) => r.variables.first)).toEqual([100, 50, 25]);
      expect(page.items).toHaveLength(25);
      expect(page.first).toBe(25);
      // The next page of the same query goes on with the size that worked.
      await c.run('issueComments', { after: page.endCursor }, ISSUES);
      expect(fake.requests.at(-1)?.variables.first).toBe(25);
      // Another query is not affected.
      await c.run('users', {});
      expect(fake.requests.at(-1)?.variables.first).toBe(100);
    });

    it('stops with complexity when ten is still too much', async () => {
      const refusal = JSON.stringify({
        errors: [{ message: 'too complex', extensions: { code: 'QUERY_TOO_COMPLEX' } }],
      });
      faults.intercept = () => ({ status: 400, body: refusal });
      const error = await failure(client().run('issues', { first: 100 }, ISSUES));
      expect(error.code).toBe('complexity');
      expect(fake.requests.map((r) => r.variables.first)).toEqual([100, 50, 25, 12, 10]);
    });
  });

  describe('a longest wait', () => {
    it('a limit that asks for more than the time allowed is refused at once, with or without Retry-After', async () => {
      faults.intercept = () => ({ rateLimited: { retryAfter: 30 } });
      const error = await failure(client({ maxWaitMs: 5_000 }).run('users', {}));
      expect(error.code).toBe('rate_limited');
      expect(slept).toEqual([]);
      expect(fake.requests).toHaveLength(1);
      fake.requests.length = 0;
      faults.intercept = () => ({ rateLimited: {} });
      expect((await failure(client({ maxWaitMs: 5_000 }).run('users', {}))).code).toBe(
        'rate_limited',
      );
      expect(slept).toEqual([]);
      expect(fake.requests).toHaveLength(1);
    });

    it('a low reserve whose reset is further away than the time allowed is refused before the next request', async () => {
      faults.intercept = (r) =>
        r.n === 1 ? { quota: { requestsRemaining: 5, resetInMs: 60_000 } } : undefined;
      const c = client({ maxWaitMs: 5_000 });
      await c.run('users', {});
      expect((await failure(c.run('users', {}))).code).toBe('rate_limited');
      expect(slept).toEqual([]);
      expect(fake.requests).toHaveLength(1);
    });

    it('waits that fit are taken, and all of them together may not pass the time allowed', async () => {
      faults.intercept = (r) =>
        r.n === 1
          ? { rateLimited: { retryAfter: 3 } }
          : r.n === 2
            ? { rateLimited: { retryAfter: 3 } }
            : undefined;
      const error = await failure(client({ maxWaitMs: 5_000 }).run('users', {}));
      expect(error.code).toBe('rate_limited');
      expect(slept).toEqual([3_000]);
      fake.requests.length = 0;
      slept.length = 0;
      faults.intercept = (r) => (r.n === 1 ? { rateLimited: { retryAfter: 4 } } : undefined);
      await client({ maxWaitMs: 5_000 }).run('users', {});
      expect(slept).toEqual([4_000]);
    });

    it('retries count against it too', async () => {
      faults.intercept = () => ({ status: 502 });
      const error = await failure(client({ maxWaitMs: 5_000 }).run('users', {}));
      expect(error.code).toBe('server');
      expect(slept).toEqual([1_000, 2_000]);
    });
  });

  describe('retries', () => {
    it('retries a 502 five times', async () => {
      faults.intercept = () => ({ status: 502, body: 'bad gateway' });
      const error = await failure(client().run('users', {}));
      expect(error.code).toBe('server');
      expect(fake.requests).toHaveLength(6);
      expect(slept).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    });

    it('goes on when the service recovers', async () => {
      faults.intercept = (r) => (r.n <= 2 ? { status: 503 } : undefined);
      const page = await client().run('users', {});
      expect(page.items.length).toBeGreaterThan(0);
      expect(slept).toEqual([1_000, 2_000]);
    });

    it('retries a dropped connection, then reports network', async () => {
      faults.intercept = () => ({ destroy: true });
      const error = await failure(client().run('users', {}));
      expect(error.code).toBe('network');
      expect(fake.requests).toHaveLength(6);
      expect(slept).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    });

    it('cuts a request that takes longer than its time, and retries it', async () => {
      faults.intercept = (r) => (r.n === 1 ? { delayMs: 600 } : undefined);
      const page = await client({ requestTimeoutMs: 150 }).run('users', {});
      expect(page.items.length).toBeGreaterThan(0);
      expect(slept).toEqual([1_000]);
    });

    it('cuts an answer that trickles in', async () => {
      faults.intercept = () => ({ slowBody: { chunks: 50, gapMs: 40 } });
      const error = await failure(client({ requestTimeoutMs: 200 }).run('users', {}));
      expect(error.code).toBe('network');
    });

    it('does not retry what retrying cannot fix', async () => {
      faults.intercept = () => ({ status: 401 });
      expect((await failure(client().run('users', {}))).code).toBe('unauthorized');
      expect(fake.requests).toHaveLength(1);
      fake.requests.length = 0;
      faults.intercept = () => ({ status: 403 });
      expect((await failure(client().run('users', {}))).code).toBe('forbidden');
      expect(fake.requests).toHaveLength(1);
      expect(slept).toEqual([]);
    });

    it('takes an unknown key for unauthorized, and Bearer is not how it is sent', async () => {
      const error = await failure(client({}, 'a-key-nobody-has').run('users', {}));
      expect(error.code).toBe('unauthorized');
    });
  });

  describe('answers that are not good', () => {
    it('partial data is refused', async () => {
      faults.intercept = () => ({ partial: true });
      const error = await failure(client().run('users', {}));
      expect(error.code).toBe('invalid_answer');
      expect(fake.requests).toHaveLength(1);
    });

    it('an answer that is not JSON, or has the wrong shape, is refused', async () => {
      faults.intercept = () => ({ badJson: true });
      expect((await failure(client().run('users', {}))).code).toBe('invalid_answer');
      faults.intercept = () => ({
        status: 200,
        body: JSON.stringify({ data: { users: { nodes: 'no', pageInfo: {} } } }),
      });
      expect((await failure(client().run('users', {}))).code).toBe('invalid_answer');
      faults.intercept = () => ({ status: 200, body: JSON.stringify({ data: null }) });
      expect((await failure(client().run('users', {}))).code).toBe('invalid_answer');
      faults.intercept = () => ({ status: 200, body: JSON.stringify([1, 2]) });
      expect((await failure(client().run('users', {}))).code).toBe('invalid_answer');
    });

    it('an invalid cursor is an invalid answer, with no retry', async () => {
      faults.expireCursors = true;
      const error = await failure(client().run('issues', { after: 'old', first: 10 }, ISSUES));
      expect(error.code).toBe('invalid_answer');
      expect(fake.requests).toHaveLength(1);
    });

    it('an answer above 20 MB is refused', async () => {
      faults.intercept = () => ({ tooBig: 21 * 1024 * 1024 });
      const error = await failure(client().run('users', {}));
      expect(error.code).toBe('too_large');
      expect(fake.requests).toHaveLength(1);
    });

    it('a redirect is not followed, and the key does not go anywhere else', async () => {
      const other = await startFakeLinear(smallWorld());
      try {
        faults.intercept = () => ({ redirect: other.http.apiUrl });
        const error = await failure(client().run('users', {}));
        expect(['network', 'invalid_answer']).toContain(error.code);
        expect(other.requests).toHaveLength(0);
      } finally {
        await other.stop();
      }
    });

    it('removes NUL and broken surrogates from every text, and keeps the rest', async () => {
      const { items } = await client().run('issues', { first: 100 }, ISSUES);
      const text = JSON.stringify(items);
      expect(text).not.toContain('\\u0000');
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
      expect(text).not.toMatch(/\u0000/);
      expect(text).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
      const nul = items.find((i) =>
        (i.payload as { title: string }).title.includes('bidirectional'),
      );
      expect(((nul?.payload ?? {}) as { description?: string }).description).toBe(
        'Contains a NUL here:  and a lone surrogate:  end.',
      );
      const hostile = items.find((i) =>
        (i.payload as { title: string }).title.startsWith('Text with'),
      );
      expect(((hostile?.payload ?? {}) as { description?: string }).description).toContain(
        '<script>',
      );
    });
  });

  describe('what it will send', () => {
    it('refuses a document that starts with mutation, and one that holds a mutation anywhere', async () => {
      const c = client();
      for (const document of [
        'mutation { issueDelete(id: "x") { success } }',
        '  mutation Archive { issueArchive(id: "x") { success } }',
        'query A { viewer { id } } mutation B { issueDelete(id: "x") { success } }',
        'subscription { issueUpdate { id } }',
        '{ viewer { id } }',
        'fragment F on User { id }',
        '',
      ]) {
        await expect(c.post(document), document).rejects.toThrow('only a single query may be sent');
      }
      expect(fake.requests).toHaveLength(0);
    });

    it('sends one request at a time', async () => {
      let inFlight = 0;
      let most = 0;
      faults.intercept = () => {
        inFlight++;
        most = Math.max(most, inFlight);
        return { delayMs: 30 };
      };
      faults.afterAnswer = () => {
        inFlight--;
      };
      const c = client();
      await Promise.all([
        c.run('users', {}),
        c.run('teams', {}),
        c.run('workflowStates', {}, ISSUES),
      ]);
      expect(most).toBe(1);
      expect(fake.requests).toHaveLength(3);
    });

    it('stops when it is told to, even in the middle of a wait', async () => {
      const controller = new AbortController();
      faults.intercept = () => ({ rateLimited: { retryAfter: 30 } });
      const c = client({
        signal: controller.signal,
        sleep: async (_ms, signal) => {
          controller.abort();
          signal?.throwIfAborted();
        },
      });
      await expect(c.run('users', {})).rejects.toThrow();
      expect(fake.requests).toHaveLength(1);
    });
  });

  describe('where it may send the key', () => {
    it('accepts the real address and a loopback stand-in marked for tests, nothing else', () => {
      const make = (http: LinearClientOptions['http']) => createLinearClient({ http, key: 'k' });
      expect(() => make(LINEAR_HTTP)).not.toThrow();
      expect(() =>
        make({ apiUrl: 'http://127.0.0.1:9/graphql', fileHosts: [], localTest: {} }),
      ).not.toThrow();
      expect(() => make({ apiUrl: 'http://127.0.0.1:9/graphql', fileHosts: [] })).toThrow();
      expect(() => make({ apiUrl: 'https://api.example.test/graphql', fileHosts: [] })).toThrow();
      expect(() =>
        make({ apiUrl: 'https://api.example.test/graphql', fileHosts: [], localTest: {} }),
      ).toThrow();
      expect(() =>
        make({ apiUrl: 'http://10.0.0.5/graphql', fileHosts: [], localTest: {} }),
      ).toThrow();
      expect(() =>
        make({ apiUrl: 'http://127.0.0.1.example.test/graphql', fileHosts: [], localTest: {} }),
      ).toThrow();
      expect(() => make({ apiUrl: `${LINEAR_HTTP.apiUrl}.example.test`, fileHosts: [] })).toThrow();
    });
  });

  describe('safe errors', () => {
    const TEXT = 'ANSWER-TEXT-THAT-MUST-NOT-LEAK';
    const MARKER = 'cursor-value-that-must-not-leak';

    /** Every way an error can be looked at, plus everything printed while it happened. */
    function everything(error: unknown, printed: string[]): string {
      const seen = new Set<unknown>();
      const parts: string[] = [];
      const visit = (value: unknown, depth: number) => {
        if (depth > 6 || value === null || value === undefined || seen.has(value)) return;
        seen.add(value);
        if (typeof value === 'string') return void parts.push(value);
        if (typeof value !== 'object' && typeof value !== 'function')
          return void parts.push(String(value));
        for (const name of Object.getOwnPropertyNames(value)) {
          parts.push(name);
          try {
            visit((value as Record<string, unknown>)[name], depth + 1);
          } catch {
            // a getter that throws holds nothing
          }
        }
        if ('cause' in (value as object)) visit((value as { cause?: unknown }).cause, depth + 1);
      };
      visit(error, 0);
      const e = error as Error;
      parts.push(String(error), e.message, e.stack ?? '', JSON.stringify(error), ...printed);
      parts.push(JSON.stringify(events));
      return parts.join('\n');
    }

    const paths: {
      name: string;
      fault: (n: number) => Fault | undefined;
      run?: 'issues' | 'users';
    }[] = [
      { name: '400 with the echo', fault: () => ({ echo: { status: 400, text: TEXT } }) },
      { name: '401 with the echo', fault: () => ({ echo: { status: 401, text: TEXT } }) },
      { name: '403 with the echo', fault: () => ({ echo: { status: 403, text: TEXT } }) },
      { name: '413 with the echo', fault: () => ({ echo: { status: 413, text: TEXT } }) },
      { name: '429 with the echo', fault: () => ({ echo: { status: 429, text: TEXT } }) },
      { name: '500 with the echo', fault: () => ({ echo: { status: 500, text: TEXT } }) },
      { name: '502 with the echo', fault: () => ({ echo: { status: 502, text: TEXT } }) },
      { name: '200 with the echo', fault: () => ({ echo: { status: 200, text: TEXT } }) },
      { name: 'complexity with the echo', fault: () => ({ echo: { status: 400, text: TEXT } }) },
      {
        name: 'an answer of the wrong shape that holds both',
        fault: () => ({
          status: 200,
          body: JSON.stringify({
            data: {
              users: {
                nodes: [{ id: { key: `${fake.keys.owner} ${TEXT}` } }],
                pageInfo: { hasNextPage: 'x', endCursor: TEXT },
              },
            },
          }),
        }),
      },
      {
        name: 'not JSON, quoting both',
        fault: () => ({ status: 200, body: `{ ${fake.keys.owner} ${TEXT} ` }),
      },
      {
        name: 'partial data that holds both',
        fault: () => ({
          status: 200,
          body: JSON.stringify({
            data: { users: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
            errors: [{ message: `${fake.keys.owner} ${TEXT}` }],
          }),
        }),
      },
      { name: 'a dropped connection', fault: () => ({ destroy: true }) },
      { name: 'rate limited for ever', fault: () => ({ rateLimited: { retryAfter: 1 } }) },
      {
        name: 'a refusal of the document',
        fault: () => ({
          status: 400,
          body: JSON.stringify({
            errors: [
              {
                message: `QUERY_TOO_COMPLEX ${fake.keys.owner} ${TEXT}`,
                extensions: { code: 'QUERY_TOO_COMPLEX' },
              },
            ],
          }),
        }),
      },
    ];

    it("no thrown error, log line or stringified error contains the key or an answer's text", async () => {
      const printed: string[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((method) =>
        vi
          .spyOn(console, method)
          .mockImplementation(
            (...args: unknown[]) => void printed.push(args.map(String).join(' ')),
          ),
      );
      const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      });
      const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      });
      let thrown = 0;
      try {
        for (const path of paths) {
          events.length = 0;
          faults.intercept = (r) => path.fault(r.n);
          const error = await client()
            .run('issues', { first: 10, after: MARKER }, ISSUES)
            .then(
              () => null,
              (e: unknown) => e,
            );
          if (error === null) continue;
          thrown++;
          expect(error, path.name).toBeInstanceOf(LinearError);
          expect((error as LinearError).message, path.name).toBe((error as LinearError).code);
          const text = everything(error, printed);
          for (const secret of [fake.keys.owner, TEXT, MARKER]) {
            expect(
              text.includes(secret),
              `${path.name}: leaks ${secret === fake.keys.owner ? 'the key' : secret}`,
            ).toBe(false);
          }
          // Not even a piece of the key.
          expect(text.includes(fake.keys.owner.slice(0, 16)), path.name).toBe(false);
        }
      } finally {
        for (const spy of [...spies, out, err]) spy.mockRestore();
      }
      expect(thrown).toBeGreaterThanOrEqual(paths.length - 1);
      // The stand-in did receive the key, so the test could have caught a leak.
      expect(fake.requests.some((r) => r.headers.authorization === fake.keys.owner)).toBe(true);
    });

    it('the code is the whole message', async () => {
      faults.intercept = () => ({ status: 403, body: TEXT });
      const error = await failure(client().run('users', {}));
      expect(error.message).toBe('forbidden');
      expect(error.name).toBe('LinearError');
      expect(Object.keys(error)).toEqual(['code']);
      expect(error.cause).toBeUndefined();
    });

    it('log lines hold codes and numbers, not texts', async () => {
      faults.intercept = (r) =>
        r.n === 1
          ? { rateLimited: { retryAfter: 2 } }
          : r.n === 2
            ? { echo: { status: 502, text: TEXT } }
            : undefined;
      await client()
        .run('users', { after: MARKER })
        .catch(() => undefined);
      expect(events.length).toBeGreaterThan(0);
      const text = JSON.stringify(events);
      expect(text).not.toContain(TEXT);
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(fake.keys.owner);
    });
  });
});
