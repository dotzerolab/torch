import { beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import {
  createRouteProbeApp,
  createWorld,
  ENDPOINTS,
  type EndpointCase,
  HANDOFF_BODY_MARK,
  patternOf,
  ROLES,
  type World,
} from '../test/endpoints.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceTokenIn } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/routes.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const HANDOFF_CASES = ENDPOINTS.filter((c) => c.name.startsWith('handoffs: '));
const STRANGER_CASES = HANDOFF_CASES.filter((c) => c.party === 'stranger');
const ORIGIN = 'http://app.example.test';

describe('handoff routes in the endpoint table', () => {
  const registered = listRoutes(createRouteProbeApp())
    .map((route) => `${route.method} ${route.path}`)
    // The file routes sit under /handoffs/:id too; their cases and counts are in files/routes.test.ts.
    .filter((pattern) => pattern.includes('/handoffs') && !/\/(files|manifest)$/.test(pattern));

  it('every /api/w/:ws/handoffs route has a case, and every case is a route', () => {
    const covered = HANDOFF_CASES.map(patternOf);
    expect(registered.filter((pattern) => !covered.includes(pattern))).toEqual([]);
    expect(covered.filter((pattern) => !registered.includes(pattern))).toEqual([]);
  });

  it('the app has the eleven handoff routes', () => {
    expect([...new Set(registered)].sort()).toEqual(
      [
        'GET /api/w/:workspaceId/handoffs/:handoffId',
        'GET /api/w/:workspaceId/handoffs/:handoffId/thread',
        'GET /api/w/:workspaceId/handoffs/inbox',
        'GET /api/w/:workspaceId/handoffs/sent',
        'POST /api/w/:workspaceId/handoffs',
        'POST /api/w/:workspaceId/handoffs/:handoffId/cancel',
        'POST /api/w/:workspaceId/handoffs/:handoffId/close',
        'POST /api/w/:workspaceId/handoffs/:handoffId/nudge',
        'POST /api/w/:workspaceId/handoffs/:handoffId/status',
        'POST /api/w/:workspaceId/handoffs/:handoffId/take',
        'POST /api/w/:workspaceId/handoffs/:handoffId/undo',
      ].sort(),
    );
  });
});

describe.skipIf(!databaseUrl)('handoff routes over HTTP', () => {
  const getDb = useSharedDatabase();
  let world: World;
  beforeAll(async () => {
    world = await createWorld(getDb());
  });

  const byName = (name: string): EndpointCase => {
    const found = ENDPOINTS.find((c) => c.name === name);
    if (!found) throw new Error(`no case ${name}`);
    return found;
  };

  /** A call that is not one of the table's cases: a given body, headers and cookie. */
  const call = async (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await world.app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          origin: ORIGIN,
          cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body:
          body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: safeJson(text) };
  };
  const safeJson = (text: string) => {
    try {
      // biome-ignore lint/suspicious/noExplicitAny: a test reads fields of answers whose shape each test asserts
      return JSON.parse(text) as Record<string, any>;
    } catch {
      return {};
    }
  };

  for (const c of STRANGER_CASES.filter((x) => x.name.endsWith('(not a party)'))) {
    it(`every role gets 404 on a handoff between two other people: ${c.name}`, async () => {
      for (const role of ROLES) {
        const attempt = await world.attempt(world.a, role, c);
        const res = await world.send(c, attempt.ids, attempt.cookie);
        expect(res, role).toEqual({ status: 404, error: 'not_found' });
      }
    });
  }

  it('a valid service token on every handoff route is 401', async () => {
    const db = getDb();
    const { secret } = await makeServiceTokenIn(db, world.a.workspaceId, world.a.ownerId, [
      world.a.teams.eng,
      world.a.teams.ops,
      world.a.teams.pub,
    ]);
    for (const c of HANDOFF_CASES) {
      const own = await world.attempt(world.a, 'owner', c);
      const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${secret}` });
      expect(res, c.name).toEqual({ status: 401, error: 'unauthenticated' });
    }
  });

  it("a session of workspace B on workspace A's handoff is refused and shows nothing", async () => {
    const c = byName('handoffs: get (as sender)');
    const theirs = await world.attempt(world.b, 'owner');
    const mine = await world.attempt(world.a, 'owner', c);
    const res = await world.sendRaw(c, mine.ids, theirs.cookie);
    // A cookie of another workspace is no session here (401), like every other route; nothing of the handoff leaks.
    expect(res.status).toBe(401);
    expect(res.text).not.toContain(HANDOFF_BODY_MARK);
  });

  it('no response contains the body or title of a handoff the caller is not party to', async () => {
    for (const c of STRANGER_CASES) {
      for (const role of ROLES) {
        const attempt = await world.attempt(world.a, role, c);
        const res = await world.sendRaw(c, attempt.ids, attempt.cookie);
        expect(res.text, `${c.name} as ${role}`).not.toContain(HANDOFF_BODY_MARK);
        expect(res.text, `${c.name} as ${role}`).not.toMatch(
          /Handoff (sent|incoming|stranger|unreleased)/,
        );
      }
    }
    // Every case as every role: a slow machine takes longer than the usual five seconds.
  }, 30_000);

  it('a party reads the body, with no caching', async () => {
    const c = byName('handoffs: get (as recipient)');
    const attempt = await world.attempt(world.a, 'member', c);
    const res = await world.sendRaw(c, attempt.ids, attempt.cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain(HANDOFF_BODY_MARK);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('Idempotency-Key replay over HTTP returns the same handoff, 201 once and a replay marker after', async () => {
    const attempt = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const path = `/api/w/${world.a.workspaceId}/handoffs`;
    const body = { title: 'Twice', body: 'Once', recipientIds: [world.a.ownerId] };
    const first = await call(attempt.cookie, 'POST', path, body, { 'idempotency-key': 'replay-1' });
    const again = await call(attempt.cookie, 'POST', path, body, { 'idempotency-key': 'replay-1' });
    expect(first.status).toBe(201);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.json.handoff.id).toBe(first.json.handoff.id);
    const other = await call(
      attempt.cookie,
      'POST',
      path,
      { ...body, body: 'Other' },
      {
        'idempotency-key': 'replay-1',
      },
    );
    expect(other.status).toBe(422);
    expect(other.json.error).toBe('idempotency_key_reused');
  });

  it('a send without a key is 400 idempotency_key_required, and a bad key is 400', async () => {
    const attempt = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const path = `/api/w/${world.a.workspaceId}/handoffs`;
    const body = { title: 'No key', body: '', recipientIds: [world.a.ownerId] };
    expect((await call(attempt.cookie, 'POST', path, body)).json.error).toBe(
      'idempotency_key_required',
    );
    const bad = await call(attempt.cookie, 'POST', path, body, { 'idempotency-key': 'has space' });
    expect(bad.status).toBe(400);
  });

  it('a send body of 100000 characters is accepted and 100001 is 400', async () => {
    const attempt = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const path = `/api/w/${world.a.workspaceId}/handoffs`;
    const send = (text: string, key: string) =>
      call(
        attempt.cookie,
        'POST',
        path,
        { title: 'Long', body: text, recipientIds: [world.a.ownerId] },
        {
          'idempotency-key': key,
        },
      );
    expect((await send('x'.repeat(100_000), 'long-1')).status).toBe(201);
    const over = await send('x'.repeat(100_001), 'long-2');
    expect(over.status).toBe(400);
    expect(over.json.error).toBe('invalid_input');
  });

  it('a body far over the limit is 413 before it is read', async () => {
    const attempt = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const res = await call(
      attempt.cookie,
      'POST',
      `/api/w/${world.a.workspaceId}/handoffs`,
      'x'.repeat(600 * 1024),
      {
        'idempotency-key': 'huge-1',
      },
    );
    expect(res.status).toBe(413);
  });

  it('a nudge too soon is 429 with Retry-After and retryAfterSeconds', async () => {
    const c = byName('handoffs: nudge (as sender)');
    const attempt = await world.attempt(world.a, 'member', c);
    const path = c.path(attempt.ids);
    const recipientId = world.a.ownerId;
    const first = await call(attempt.cookie, 'POST', path, { recipientId });
    expect(first.status).toBe(200);
    expect(first.json.nudged).toHaveLength(1);
    const second = await call(attempt.cookie, 'POST', path, { recipientId });
    expect(second.status).toBe(429);
    expect(second.json.error).toBe('nudge_too_soon');
    expect(second.json.details.retryAfterSeconds).toBeGreaterThan(3500);
    expect(Number(second.headers.get('retry-after'))).toBe(second.json.details.retryAfterSeconds);
  });

  it('the whole flow: send, undo, send, read, take, status, close, reopen', async () => {
    const sender = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const recipient = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const base = `/api/w/${world.a.workspaceId}/handoffs`;
    const created = await call(
      sender.cookie,
      'POST',
      base,
      {
        title: 'Flow',
        body: 'Do it',
        recipientIds: [recipient.ids.selfId],
      },
      { 'idempotency-key': 'flow-1' },
    );
    expect(created.status).toBe(201);
    const id = created.json.handoff.id as string;
    expect(created.json.handoff.releasedAt).toBeNull();

    // Before release the recipient sees nothing; the sender sees it in Sent and can take it back.
    expect((await call(recipient.cookie, 'GET', `${base}/${id}`)).status).toBe(404);
    expect(
      (await call(sender.cookie, 'GET', `${base}/sent`)).json.handoffs.map(
        (h: { id: string }) => h.id,
      ),
    ).toContain(id);
    const undone = await call(sender.cookie, 'POST', `${base}/${id}/undo`);
    expect(undone.status).toBe(200);
    expect((await call(sender.cookie, 'GET', `${base}/${id}`)).status).toBe(404);

    const kept = await call(
      sender.cookie,
      'POST',
      base,
      {
        title: 'Flow',
        body: 'Do it',
        recipientIds: [recipient.ids.selfId],
      },
      { 'idempotency-key': 'flow-2' },
    );
    const keptId = kept.json.handoff.id as string;
    const { releaseDue } = await import('./release.ts');
    await releaseDue(getDb().orm, {
      now: () => new Date(Date.now() + 120_000),
      workspaceId: world.a.workspaceId,
    });

    const inbox = await call(recipient.cookie, 'GET', `${base}/inbox`);
    expect(inbox.json.handoffs.map((h: { id: string }) => h.id)).toEqual([keptId]);
    const taken = await call(recipient.cookie, 'POST', `${base}/${keptId}/take`);
    expect(taken.json.handoff.recipients[0].status).toBe('downloaded');
    const working = await call(recipient.cookie, 'POST', `${base}/${keptId}/status`, {
      status: 'working',
    });
    expect(working.json.recipient.status).toBe('working');
    const back = await call(recipient.cookie, 'POST', `${base}/${keptId}/status`, {
      status: 'downloaded',
    });
    expect(back.status).toBe(409);
    expect(back.json.error).toBe('invalid_transition');
    expect(
      (await call(recipient.cookie, 'POST', `${base}/${keptId}/status`, { status: 'new' })).status,
    ).toBe(400);
    const closed = await call(sender.cookie, 'POST', `${base}/${keptId}/close`, {});
    expect(closed.json.closed).toEqual([recipient.ids.selfId]);
    const reopened = await call(recipient.cookie, 'POST', `${base}/${keptId}/status`, {
      status: 'working',
    });
    expect(reopened.json.recipient.closedBySender).toBe(false);
    expect(
      (await call(recipient.cookie, 'GET', `${base}/${keptId}/thread`)).json.handoffs,
    ).toHaveLength(1);
    expect((await call(sender.cookie, 'POST', `${base}/${keptId}/cancel`)).json.id).toBe(keptId);
    expect((await call(recipient.cookie, 'GET', `${base}/${keptId}`)).status).toBe(404);
  });

  it('list parameters are checked: a bad limit or cursor is 400', async () => {
    const attempt = await world.attempt(world.a, 'member');
    const base = `/api/w/${world.a.workspaceId}/handoffs`;
    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=!!', 'includeClosed=maybe']) {
      expect((await call(attempt.cookie, 'GET', `${base}/inbox?${query}`)).status, query).toBe(400);
    }
    expect(
      (await call(attempt.cookie, 'GET', `${base}/sent?includeClosed=true&limit=100`)).status,
    ).toBe(200);
  });

  it('a workspace of another fixture is untouched by a send across workspaces', async () => {
    const f = await createWorkspaceFixture(getDb().orm);
    const attempt = await world.attempt(world.a, 'member', byName('handoffs: send'));
    const res = await call(
      attempt.cookie,
      'POST',
      `/api/w/${world.a.workspaceId}/handoffs`,
      {
        title: 'Across',
        body: '',
        recipientIds: [f.members.member.id],
      },
      { 'idempotency-key': 'across-1' },
    );
    expect(res.status).toBe(422);
    expect(res.json.error).toBe('invalid_recipient');
  });
});
