// An operation of /api/v1 as data: its path, its inputs, its answer and the refusals it may give. The registry
// (registry.ts) lists them; `mountOperations` turns each into a route, and the OpenAPI document (openapi.ts) is built
// from the same list, so the two cannot disagree about what a route takes or answers.
//
// What `mountOperations` does before a handler runs, for every operation the same way:
//   1. the Idempotency-Key header: a write needs one (400 `idempotency_key_required`), a malformed one is 400;
//   2. the query string, parsed by the operation's schema (an unknown or repeated parameter is 400, never ignored: a
//      misspelled `updatedAfter` must not quietly return everything);
//   3. the JSON body, parsed by the operation's schema (malformed JSON, a missing, unknown or mistyped field is 400).
// A handler therefore never sees input nobody checked, and every refusal is in the envelope (envelope.ts).
import type { Hono } from 'hono';
import type { ZodObject, ZodType } from 'zod';
import { z } from 'zod';
import type { Orm } from '../db.ts';
import type { IssueApiError, IssueErrorCode } from '../issues/errors.ts';
import { answerHeaders, idempotencyKeyOf } from '../issues/http.ts';
import type { ServiceCaller } from './auth.ts';
import { v1Error, v1InvalidJson } from './envelope.ts';

export type V1Env = { Variables: { caller: ServiceCaller } };

/** The status each refusal code is answered with on /api/v1 (`invalid_input` is also 413 for a body that is too large). */
export const V1_ERROR_STATUS = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  invalid_input: 400,
  invalid_reference: 422,
  invalid_state: 400,
  invalid_assignee: 400,
  parent_cycle: 422,
  issue_archived: 409,
  external_ref_exists: 409,
  team_moving: 409,
  idempotency_key_required: 400,
  idempotency_key_reused: 422,
  rate_limited: 429,
  cursor_expired: 410,
} as const satisfies Partial<Record<IssueErrorCode, IssueApiError['status']>>;
export type V1ErrorCode = keyof typeof V1_ERROR_STATUS;

/** What a handler is given: parsed input, never the raw request. */
export type OperationCall = {
  orm: Orm;
  caller: ServiceCaller;
  /** The query string as the operation's `request.query` parsed it (an empty object when it has none). */
  query: unknown;
  /** The JSON body as `request.body` parsed it; `undefined` when the operation has no body. */
  body: unknown;
  /** The values of the `{name}` parts of the path. */
  params: Record<string, string>;
  /** Present on a write (the operation's `request.idempotent`); the rule has been checked. */
  idempotencyKey?: string;
};

export type Operation = {
  /** The OpenAPI `operationId`: a lower camel case verb phrase, unique. */
  id: string;
  method: 'get' | 'post' | 'patch';
  /** Relative to `/api/v1`, with OpenAPI placeholders: `/issues/{issue}`. */
  path: string;
  summary: string;
  /** What each `{name}` of the path is, for the document. */
  params?: Record<string, string>;
  request?: { query?: ZodObject; body?: ZodType; idempotent?: boolean };
  success: { status: 200 | 201; body: ZodType };
  /** The refusals of the operation itself; the ones every operation can give (`impliedErrors`) are not repeated here. */
  errors: readonly V1ErrorCode[];
  handler: (call: OperationCall) => Promise<Response>;
};

/**
 * The refusals every operation can give, so no operation lists them: 401 and 429 (the token and its limit, checked
 * before any route), 400 `invalid_input` (the query string is always checked, strictly) and, for a write, 400
 * `idempotency_key_required`. A 500 is the envelope's `internal`, documented on every operation too.
 */
export const impliedErrors = (op: Operation): readonly V1ErrorCode[] => [
  'unauthenticated',
  'rate_limited',
  'invalid_input',
  ...(op.request?.idempotent ? (['idempotency_key_required'] as const) : []),
];

/** `/issues/{issue}` -> `/issues/:issue`: the form Hono registers. */
export const honoPath = (path: string): string => path.replace(/\{(\w+)\}/g, ':$1');

/** A success: the status of the operation, never cached, marked when it is the stored answer of an earlier request. */
export const respond = (status: 200 | 201, body: unknown, replayed = false): Response =>
  Response.json(body, { status, headers: answerHeaders(replayed) });

/** A refusal from a service, in the envelope. */
export const failure = (error: IssueApiError): Response =>
  v1Error(error.code, error.status, { message: error.message, details: error.details });

/** `field: what is wrong`, the first issue only: the shape the session API answers too. */
function firstIssue(error: z.ZodError): string {
  const first = error.issues[0];
  const where = first?.path.length ? `${first.path.join('.')}: ` : '';
  return `${where}${first?.message ?? 'The request is not valid.'}`;
}

const NO_QUERY = z.strictObject({});

function parseQuery(url: string, schema: ZodObject): { value: unknown } | Response {
  const seen = new Map<string, string>();
  for (const [name, value] of new URL(url).searchParams) {
    if (seen.has(name)) {
      return v1Error('invalid_input', 400, { message: `${name} is given more than once.` });
    }
    seen.set(name, value);
  }
  const parsed = schema.safeParse(Object.fromEntries(seen));
  if (parsed.success) return { value: parsed.data };
  return v1Error('invalid_input', 400, { message: firstIssue(parsed.error) });
}

async function parseBody(req: Request, schema: ZodType): Promise<{ value: unknown } | Response> {
  let json: unknown;
  try {
    json = JSON.parse(await req.text());
  } catch {
    return v1InvalidJson();
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { value: parsed.data };
  return v1Error('invalid_input', 400, { message: firstIssue(parsed.error) });
}

/** Registers every operation on the v1 sub-app (the auth, the limit and the body limit are its middleware). */
export function mountOperations(
  app: Hono<V1Env>,
  operations: readonly Operation[],
  deps: { orm: Orm },
): void {
  for (const op of operations) {
    app[op.method](honoPath(op.path), async (c) => {
      let idempotencyKey: string | undefined;
      if (op.request?.idempotent) {
        const key = idempotencyKeyOf(c);
        if (key instanceof Response) return key;
        if (key === undefined) return v1Error('idempotency_key_required', 400);
        idempotencyKey = key;
      }

      const query = parseQuery(c.req.url, op.request?.query ?? NO_QUERY);
      if (query instanceof Response) return query;

      let body: unknown;
      if (op.request?.body) {
        const parsed = await parseBody(c.req.raw, op.request.body);
        if (parsed instanceof Response) return parsed;
        body = parsed.value;
      }

      return op.handler({
        orm: deps.orm,
        caller: c.get('caller'),
        query: query.value,
        body,
        params: c.req.param() as Record<string, string>,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
    });
  }
}
