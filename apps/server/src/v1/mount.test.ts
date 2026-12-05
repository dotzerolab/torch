// `mountOperations` turns registry entries into routes: it parses the inputs, enforces the Idempotency-Key rule and
// answers every refusal in the envelope, so a handler never sees input nobody checked. No database: a fake caller.
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Orm } from '../db.ts';
import type { ServiceCaller } from './auth.ts';
import { mountOperations, type Operation, type OperationCall, respond } from './operation.ts';
import type { V1Env } from './routes.ts';

const caller = { accountId: 'account', tokenId: 'token' } as unknown as ServiceCaller;
const orm = {} as Orm;

function appWith(op: Operation) {
  const app = new Hono<V1Env>();
  app.use('*', async (c, next) => {
    c.set('caller', caller);
    return next();
  });
  mountOperations(app, [op], { orm });
  return app;
}

const thing = (handler: Operation['handler']): Operation => ({
  id: 'makeThing',
  method: 'post',
  path: '/things/{thing}',
  summary: 'Make a thing',
  request: {
    query: z.strictObject({ limit: z.string().regex(/^\d+$/).optional() }),
    body: z.strictObject({ name: z.string().min(1), size: z.number().int().optional() }),
    idempotent: true,
  },
  success: { status: 201, body: z.object({ ok: z.boolean() }) },
  errors: ['invalid_input', 'idempotency_key_required'],
  handler,
});

const send = (
  app: Hono<V1Env>,
  init: { path?: string; body?: string; key?: string | null; method?: string } = {},
) =>
  app.request(init.path ?? '/things/t-1?limit=5', {
    method: init.method ?? 'POST',
    headers: {
      ...(init.key === null ? {} : { 'idempotency-key': init.key ?? 'key-1' }),
      'content-type': 'application/json',
    },
    body: init.body ?? JSON.stringify({ name: 'a' }),
  });

const refused = async (res: Response) => {
  expect(res.headers.get('cache-control')).toBe('no-store');
  return (await res.json()) as { error: string; message: string };
};

describe('mountOperations', () => {
  it('hands the handler parsed query, body, params, the key and the caller', async () => {
    const handler = vi.fn(async (_call: OperationCall) => respond(201, { ok: true }));
    const res = await send(appWith(thing(handler)));

    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(handler).toHaveBeenCalledTimes(1);
    const call = handler.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      caller,
      orm,
      query: { limit: '5' },
      body: { name: 'a' },
      params: { thing: 't-1' },
      idempotencyKey: 'key-1',
    });
  });

  it('a write without Idempotency-Key is 400 idempotency_key_required, and the handler is not called', async () => {
    const handler = vi.fn(async () => respond(201, { ok: true }));
    const res = await send(appWith(thing(handler)), { key: null });

    expect(res.status).toBe(400);
    expect((await refused(res)).error).toBe('idempotency_key_required');
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['a space in it', 'two words'],
    ['129 characters', 'k'.repeat(129)],
    ['an empty value', ''],
  ])('a malformed Idempotency-Key (%s) is 400 invalid_input', async (_name, key) => {
    const handler = vi.fn(async () => respond(201, { ok: true }));
    const res = await send(appWith(thing(handler)), { key });

    expect(res.status).toBe(400);
    expect((await refused(res)).error).toBe('invalid_input');
    expect(handler).not.toHaveBeenCalled();
  });

  it('an operation that is not a write ignores the header', async () => {
    const op: Operation = {
      ...thing(async (call) => respond(200, { ok: call.idempotencyKey === undefined })),
      method: 'get',
      request: { query: z.strictObject({}) },
      success: { status: 200, body: z.object({ ok: z.boolean() }) },
    };
    const res = await appWith(op).request('/things/t-1', {
      headers: { 'idempotency-key': 'whatever' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it.each([
    ['an unknown query parameter', '/things/t-1?lmit=5', 'lmit'],
    ['a query parameter given twice', '/things/t-1?limit=1&limit=2', 'limit'],
    ['a query value of the wrong shape', '/things/t-1?limit=abc', 'limit'],
  ])('%s is 400 invalid_input naming it', async (_name, path, named) => {
    const handler = vi.fn(async () => respond(201, { ok: true }));
    const res = await send(appWith(thing(handler)), { path });

    expect(res.status).toBe(400);
    const body = await refused(res);
    expect(body.error).toBe('invalid_input');
    expect(body.message).toContain(named);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing field', '{}', 'name'],
    ['a field of the wrong type', '{"name":"a","size":"big"}', 'size'],
    ['an unknown field', '{"name":"a","extra":1}', 'extra'],
  ])('%s is 400 invalid_input with the first issue', async (_name, body, named) => {
    const handler = vi.fn(async () => respond(201, { ok: true }));
    const res = await send(appWith(thing(handler)), { body });

    expect(res.status).toBe(400);
    const answer = await refused(res);
    expect(answer.error).toBe('invalid_input');
    expect(answer.message).toContain(named);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed JSON', '{"name":'],
    ['no body at all', ''],
    ['text that is not JSON', 'name=a'],
  ])('%s is 400 invalid_input in the envelope', async (_name, body) => {
    const handler = vi.fn(async () => respond(201, { ok: true }));
    const res = await send(appWith(thing(handler)), { body });

    expect(res.status).toBe(400);
    expect(await refused(res)).toEqual({
      error: 'invalid_input',
      message: 'The request body is not valid JSON.',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('a replayed answer is marked, a fresh one is not', async () => {
    const replayed = await send(appWith(thing(async () => respond(201, { ok: true }, true))));
    const fresh = await send(appWith(thing(async () => respond(201, { ok: true }))));

    expect(replayed.headers.get('idempotent-replayed')).toBe('true');
    expect(fresh.headers.get('idempotent-replayed')).toBeNull();
  });
});
