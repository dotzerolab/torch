// Test harness for /api/v1: a workspace, an account with a token, and a `call` that goes through the real app and
// checks each answer against the registry: a success must parse with its operation's `success.body` and carry the
// operation's status; a refusal must be the envelope, with a code its operation lists (or one every operation can give).
// `assertRecorded()` is the last test of a file: it fails when a code was seen that no `errors` list names.
import { expect } from 'vitest';
import { z } from 'zod';
import type { Db } from '../db.ts';
import { honoPath, impliedErrors, type Operation } from '../v1/operation.ts';
import { V1_OPERATIONS } from '../v1/registry.ts';
import { createAuthTestApp } from './auth-app.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from './fixtures.ts';
import { makeServiceToken, type TestServiceToken } from './service-tokens.ts';

export const envelopeSchema = z.strictObject({
  error: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export type V1Answer = {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: an answer is JSON that the tests read field by field
  json: any;
  headers: Headers;
  /** True when the answer carries `Idempotent-Replayed: true`. */
  replayed: boolean;
  operation: Operation | undefined;
};

export type V1Request = {
  query?: Record<string, string>;
  body?: unknown;
  /** Raw body text; wins over `body`. */
  text?: string;
  /** The Idempotency-Key header; omitted for a read. */
  key?: string;
  headers?: Record<string, string>;
};

const patternOf = (op: Operation) =>
  new RegExp(`^/api/v1${honoPath(op.path).replace(/:\w+/g, '[^/]+')}$`);

/** The operation a request is for, by method and path; undefined for what no operation matches. */
export function operationFor(method: string, pathname: string): Operation | undefined {
  return V1_OPERATIONS.find(
    (op) => op.method.toUpperCase() === method.toUpperCase() && patternOf(op).test(pathname),
  );
}

export function createV1Harness(getDb: () => Db) {
  const seen = new Map<string, Set<string>>();

  const record = (operation: Operation, code: string) => {
    const codes = seen.get(operation.id) ?? new Set<string>();
    codes.add(code);
    seen.set(operation.id, codes);
  };

  /** A request with a bearer token (or none), checked against the registry. */
  function caller(secret: string | undefined) {
    const t = createAuthTestApp(getDb());
    return async (method: string, path: string, req: V1Request = {}): Promise<V1Answer> => {
      const search = req.query ? `?${new URLSearchParams(req.query)}` : '';
      const res = await t.request(method, `${path}${search}`, req.text ?? req.body, {
        origin: null,
        headers: {
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
          ...(req.key === undefined ? {} : { 'idempotency-key': req.key }),
          ...req.headers,
        },
      });
      const text = await res.text();
      const json = text ? JSON.parse(text) : undefined;
      const operation = operationFor(method, path);
      expect(res.headers.get('cache-control'), `${method} ${path}`).toBe('no-store');
      if (operation) {
        if (res.status === operation.success.status) {
          const parsed = operation.success.body.safeParse(json);
          expect(parsed.success, `${operation.id}: answer does not match its schema: ${text}`).toBe(
            true,
          );
        } else {
          expect(envelopeSchema.safeParse(json).success, `${method} ${path}: ${text}`).toBe(true);
          record(operation, json.error);
        }
      }
      return {
        status: res.status,
        json,
        headers: res.headers,
        replayed: res.headers.get('idempotent-replayed') === 'true',
        operation,
      };
    };
  }

  /** A fresh workspace with an account listed in `teamIds` (default: the public ENG team) and one token. */
  async function setup(
    opts: { teamIds?: (f: WorkspaceFixture) => string[]; rateLimitPerMinute?: number } = {},
  ) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made: TestServiceToken = await makeServiceToken(db, f, {
      teamIds: opts.teamIds?.(f),
      rateLimitPerMinute: opts.rateLimitPerMinute,
    });
    return { db, f, ...made, call: caller(made.secret), as: caller };
  }

  /** The last test of a file: every refusal that was seen is one its operation lists, or one every operation gives. */
  function assertRecorded() {
    expect(seen.size, 'no operation was called through the harness').toBeGreaterThan(0);
    for (const [id, codes] of seen) {
      const op = V1_OPERATIONS.find((candidate) => candidate.id === id);
      if (!op) throw new Error(`no operation ${id}`);
      const allowed = new Set<string>([...impliedErrors(op), ...op.errors, 'internal']);
      for (const code of codes) expect(allowed.has(code), `${id} answered ${code}`).toBe(true);
    }
  }

  return { setup, caller, assertRecorded, seen };
}
