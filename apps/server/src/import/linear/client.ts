// The only code that talks to Linear's API, and the only file that holds the key.
//
// What it promises:
//  - It sends the key bare (`Authorization: <key>`) to the one address it was built with, follows no redirect, and
//    sends only documents that are a single `query`: nothing it does can change data in Linear.
//  - It stays inside Linear's limits: one request at a time, a wait for `Retry-After` when told to slow down, a wait for
//    the reset time when the reserve of the account runs low (so the person's other tools keep working), a smaller
//    page when a query is too complex, and a few retries with growing pauses for a service that is down.
//  - A page is never partial: an answer that carries errors is refused as a whole.
//  - Everything it throws is a `LinearError` whose message is a code. No error, cause, stack or log line holds the key,
//    a piece of an answer, or a piece of the request, so nothing that reaches a log or a report can leak them.
import type { ImportHttp } from '../phase.ts';
import { LINEAR_HTTP } from '../phase.ts';
import { type ParsedPage, QUERIES, type QueryName, type QueryOptions } from './queries.ts';

export type LinearErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'complexity'
  | 'invalid_answer'
  | 'too_large'
  | 'network'
  | 'server';

export class LinearError extends Error {
  readonly code: LinearErrorCode;
  constructor(code: LinearErrorCode) {
    super(code);
    this.code = code;
  }
}
// Not an own property: the only own, enumerable field of an error is its code.
Object.defineProperty(LinearError.prototype, 'name', { value: 'LinearError' });

/** What the client says about itself while it works. Codes and numbers only, never a text from an answer. */
export type ClientEvent =
  | { event: 'request'; query?: QueryName; attempt: number }
  | { event: 'retry'; code: 'network' | 'server'; attempt: number; waitMs: number }
  | { event: 'limited'; waitMs: number; inARow: number }
  | { event: 'reserve'; waitMs: number }
  | { event: 'smaller_page'; query: QueryName; first: number };

export type LinearClientOptions = {
  http: ImportHttp;
  key: string;
  now?: () => number;
  /** Waits `ms`; rejects when `signal` is aborted. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (event: ClientEvent) => void;
  /** Stops the client: a wait or a request in progress ends with the reason of the signal. */
  signal?: AbortSignal;
  /** Time one request may take, from sending to the last byte of the answer. Default 60 s. */
  requestTimeoutMs?: number;
  /**
   * The longest the client may wait in all, for a limit, a low reserve or a retry. A wait that would pass it is not taken:
   * a limit or a reserve then ends the call with `rate_limited` at once, a retry with the error that caused it. Default:
   * no bound, as a whole run needs.
   */
  maxWaitMs?: number;
  /** Pauses between the tries of a request to a service that does not answer; the default is 1, 2, 4, 8 and 16 seconds. */
  retryPausesMs?: readonly number[];
  /** Called with the time a wait ends, and with `null` when it is over. */
  onWait?: (until: Date | null) => void | Promise<void>;
};

export type ClientPage = ParsedPage & {
  /** The answer as it came, cleaned of NUL and broken surrogates. */
  data: unknown;
  /** The page size that was used in the end. */
  first: number;
};

export type LinearClient = {
  run(
    name: QueryName,
    page: { after?: string | null; first?: number },
    options?: QueryOptions,
  ): Promise<ClientPage>;
  /** Sends one document, a single `query`; returns its `data`. */
  post(document: string, variables?: Record<string, unknown>): Promise<unknown>;
  /** What the last answer said was left of the limits of the account. */
  readonly quota: { requests: number | null; points: number | null };
};

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ANSWER_BYTES = 20 * 1024 * 1024;
const RETRY_PAUSES_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const MAX_LIMITED_IN_A_ROW = 5;
const DEFAULT_LIMITED_WAIT_MS = 60_000;
const MAX_WAIT_MS = 3_600_000;
const RESERVE_REQUESTS = 100;
const RESERVE_POINTS = 50_000;
const SMALLEST_PAGE = 10;

export function createLinearClient(options: LinearClientOptions): LinearClient {
  const { http, signal, onWait } = options;
  const key = options.key;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? (() => undefined);
  const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const retryPauses = options.retryPausesMs ?? RETRY_PAUSES_MS;
  let budgetMs = options.maxWaitMs ?? Number.POSITIVE_INFINITY;
  /** Takes `ms` out of the time allowed for waiting; false when there is not enough left. */
  const spend = (ms: number): boolean => {
    if (ms > budgetMs) return false;
    budgetMs -= ms;
    return true;
  };
  assertAllowedAddress(http);

  const quota: { requests: number | null; points: number | null } = {
    requests: null,
    points: null,
  };
  /** When the reserve is low, the time at which the limit starts to refill. */
  let holdUntil: number | null = null;
  const sizes = new Map<QueryName, number>();
  let queue: Promise<unknown> = Promise.resolve();

  const wait = async (ms: number): Promise<void> => {
    await onWait?.(new Date(now() + ms));
    try {
      await sleep(ms, signal);
    } finally {
      await onWait?.(null);
    }
  };

  async function holdForReserve(): Promise<void> {
    if (holdUntil === null) return;
    const ms = Math.min(Math.max(0, holdUntil - now()), MAX_WAIT_MS);
    holdUntil = null;
    quota.requests = null;
    quota.points = null;
    if (ms <= 0) return;
    if (!spend(ms)) throw new LinearError('rate_limited');
    log({ event: 'reserve', waitMs: ms });
    await wait(ms);
  }

  function learn(headers: Headers): void {
    const requests = number(headers.get('x-ratelimit-requests-remaining'));
    const points = number(headers.get('x-ratelimit-complexity-remaining'));
    if (requests !== null) quota.requests = requests;
    if (points !== null) quota.points = points;
    const resets: number[] = [];
    if (requests !== null && requests < RESERVE_REQUESTS) {
      const reset = number(headers.get('x-ratelimit-requests-reset'));
      if (reset !== null) resets.push(reset);
    }
    if (points !== null && points < RESERVE_POINTS) {
      const reset = number(headers.get('x-ratelimit-complexity-reset'));
      if (reset !== null) resets.push(reset);
    }
    holdUntil = resets.length > 0 ? Math.max(...resets) : null;
  }

  /** One request, one answer. Throws a `LinearError` for what cannot be retried, `Retry` for what can. */
  async function once(document: string, variables: Record<string, unknown>): Promise<Outcome> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const both = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response: Response;
    let text: string;
    try {
      response = await fetch(http.apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: key },
        body: JSON.stringify({ query: document, variables }),
        redirect: 'error',
        signal: both,
      });
      learn(response.headers);
      text = await readLimited(response, both);
    } catch (error) {
      if (error instanceof LinearError) throw error;
      if (signal?.aborted) throw signal.reason ?? error;
      return { kind: 'retry', code: 'network' };
    }
    return classify(response.status, response.headers, text);
  }

  async function send(
    document: string,
    variables: Record<string, unknown>,
    query?: QueryName,
  ): Promise<unknown> {
    let attempt = 0;
    let limited = 0;
    for (;;) {
      signal?.throwIfAborted();
      await holdForReserve();
      log({ event: 'request', query, attempt: attempt + 1 });
      const outcome = await once(document, variables);
      if (outcome.kind === 'ok') return outcome.data;
      if (outcome.kind === 'fail') throw new LinearError(outcome.code);
      if (outcome.kind === 'limited') {
        limited++;
        if (limited >= MAX_LIMITED_IN_A_ROW) throw new LinearError('rate_limited');
        const ms = outcome.retryAfterMs ?? DEFAULT_LIMITED_WAIT_MS;
        if (!spend(ms)) throw new LinearError('rate_limited');
        log({ event: 'limited', waitMs: ms, inARow: limited });
        holdUntil = null;
        await wait(ms);
        continue;
      }
      limited = 0;
      const pause = retryPauses[attempt];
      if (pause === undefined || !spend(pause)) throw new LinearError(outcome.code);
      attempt++;
      log({ event: 'retry', code: outcome.code, attempt, waitMs: pause });
      await wait(pause);
    }
  }

  const post = async (
    document: string,
    variables: Record<string, unknown> = {},
  ): Promise<unknown> => {
    assertSingleQuery(document);
    const turn = queue.then(() => send(document, variables));
    queue = turn.catch(() => undefined);
    return turn;
  };

  return {
    post,
    quota,
    async run(name, page, scope = {}) {
      const definition = QUERIES[name];
      const requested = page.first ?? sizes.get(name) ?? definition.pageSize;
      let first = requested;
      for (;;) {
        const variables: Record<string, unknown> = { ...definition.variables(scope) };
        if (definition.pageSize > 0) {
          variables.first = first;
          variables.after = page.after ?? null;
        }
        const run = queue.then(() => send(definition.document, variables, name));
        queue = run.catch(() => undefined);
        let data: unknown;
        try {
          data = await run;
        } catch (error) {
          if (
            error instanceof LinearError &&
            error.code === 'complexity' &&
            definition.pageSize > 0 &&
            first > SMALLEST_PAGE
          ) {
            first = Math.max(SMALLEST_PAGE, Math.floor(first / 2));
            sizes.set(name, first);
            log({ event: 'smaller_page', query: name, first });
            continue;
          }
          throw error;
        }
        let parsed: ParsedPage;
        try {
          parsed = definition.parse(data);
        } catch {
          // What was wrong with the answer may quote it; only the fact that it was wrong is kept.
          throw new LinearError('invalid_answer');
        }
        return { ...parsed, data, first };
      }
    },
  };
}

// ---------------------------------------------------------------- one answer

type Outcome =
  | { kind: 'ok'; data: unknown }
  | { kind: 'fail'; code: LinearErrorCode }
  | { kind: 'limited'; retryAfterMs: number | null }
  | { kind: 'retry'; code: 'network' | 'server' };

function classify(status: number, headers: Headers, text: string): Outcome {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const codes = errorCodes(body);
  const retryAfterMs = retryAfter(headers.get('retry-after'));
  if (status === 429 || codes.some((c) => c.includes('RATELIMITED')))
    return { kind: 'limited', retryAfterMs };
  if (
    status === 401 ||
    codes.some((c) => c.includes('AUTHENTICATION') || c.includes('UNAUTHENTICATED'))
  ) {
    return { kind: 'fail', code: 'unauthorized' };
  }
  if (status === 403 || codes.some((c) => c.includes('FORBIDDEN')))
    return { kind: 'fail', code: 'forbidden' };
  if (codes.some((c) => c.includes('COMPLEX'))) return { kind: 'fail', code: 'complexity' };
  if (status === 413) return { kind: 'fail', code: 'too_large' };
  if (status >= 500) return { kind: 'retry', code: 'server' };
  if (status < 200 || status >= 300) return { kind: 'fail', code: 'invalid_answer' };
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    return { kind: 'fail', code: 'invalid_answer' };
  const answer = body as { data?: unknown; errors?: unknown };
  // Data with errors is a partial page: never used. No data at all is no answer.
  if (answer.errors !== undefined && answer.errors !== null)
    return { kind: 'fail', code: 'invalid_answer' };
  if (answer.data === null || typeof answer.data !== 'object')
    return { kind: 'fail', code: 'invalid_answer' };
  return { kind: 'ok', data: clean(answer.data) };
}

function errorCodes(body: unknown): string[] {
  if (body === null || typeof body !== 'object') return [];
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  const codes: string[] = [];
  for (const entry of errors) {
    const code = (entry as { extensions?: { code?: unknown } } | null)?.extensions?.code;
    if (typeof code === 'string') codes.push(code.toUpperCase());
  }
  return codes;
}

/** Seconds, from 1 to an hour; anything else (missing, not a number, too long) is not believed. */
function retryAfter(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const seconds = Number(value);
  return seconds >= 1 && seconds <= MAX_WAIT_MS / 1000 ? seconds * 1000 : null;
}

function number(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readLimited(response: Response, signal: AbortSignal): Promise<string> {
  const declared = number(response.headers.get('content-length'));
  if (declared !== null && declared > MAX_ANSWER_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new LinearError('too_large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    signal.throwIfAborted();
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new LinearError('too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------------------------------------------------------------- text

/** NUL cannot be stored in the database, and a lone surrogate is not text: both are removed from every string. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is what is being removed
const BROKEN = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function clean<T>(value: T): T {
  if (typeof value === 'string') return value.replace(BROKEN, '') as T;
  if (Array.isArray(value)) return value.map(clean) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = clean(v);
    return out as T;
  }
  return value;
}

// ---------------------------------------------------------------- what may be sent, and where

function assertSingleQuery(document: string): void {
  const text = document.replace(/#[^\n]*/g, '').trim();
  const queries = text.match(/\bquery\b/g)?.length ?? 0;
  if (
    !/^query\b/.test(text) ||
    queries !== 1 ||
    /\b(mutation|subscription|fragment)\b/.test(text)
  ) {
    throw new Error('only a single query may be sent');
  }
}

function assertAllowedAddress(http: ImportHttp): void {
  if (http.apiUrl === LINEAR_HTTP.apiUrl) return;
  if (http.localTest) {
    try {
      const url = new URL(http.apiUrl);
      const loopback = /^127(\.\d{1,3}){3}$/.test(url.hostname) || url.hostname === '[::1]';
      if ((url.protocol === 'http:' || url.protocol === 'https:') && loopback && !url.username)
        return;
    } catch {
      // not an address
    }
  }
  throw new Error('the address of the API is not one this client may use');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
