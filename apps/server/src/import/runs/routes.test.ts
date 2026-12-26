import { importConnection, importRun, session } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../../auth/tokens.ts';
import { openSession } from '../../test/admin-helpers.ts';
import { createAuthTestApp } from '../../test/auth-app.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../../test/fixtures.ts';
import { OPTIONS, testSecrets } from '../../test/import-runs.ts';
import { smallWorld } from '../../test/linear/fixtures.ts';
import { type FakeLinear, startFakeLinear } from '../../test/linear/server.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[import/runs/routes.test] SKIPPED: DATABASE_URL is not set.');
}

describe.skipIf(!databaseUrl)('the import routes', () => {
  const getDb = useSharedDatabase();
  const secrets = testSecrets();
  let fake: FakeLinear;
  beforeAll(async () => {
    fake = await startFakeLinear(smallWorld());
  });
  afterAll(async () => {
    await fake.stop();
  });

  async function world(over: { secrets?: typeof secrets | undefined } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createAuthTestApp(db, {
      secrets: 'secrets' in over ? over.secrets : secrets,
      importHttp: fake.http,
    });
    const as = async (who: keyof WorkspaceFixture['members']) =>
      (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
    const base = `/api/w/${f.workspaceId}/import`;
    const call = (method: string, path: string, body: unknown, cookie?: string) =>
      t.request(method, `${base}${path}`, body, { cookie });
    return { db, f, t, as, base, call };
  }

  /** Makes this person's sign-in older than an hour. */
  async function ageSession(db: ReturnType<typeof getDb>, cookie: string) {
    const token = cookie.split('=')[1] ?? '';
    await db.orm
      .update(session)
      .set({ createdAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(session.tokenHash, hashToken(token)));
  }

  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

  it('without SECRETS_KEY the state says the import is off and everything else is 404', async () => {
    const w = await world({ secrets: undefined });
    const cookie = await w.as('admin');
    const state = await w.call('GET', '', undefined, cookie);
    expect(state.status).toBe(200);
    expect(await json(state)).toEqual({ enabled: false });
    expect((await w.call('POST', '/connection', { apiKey: fake.keys.owner }, cookie)).status).toBe(
      404,
    );
    expect((await w.call('DELETE', '/connection', undefined, cookie)).status).toBe(404);
    expect(
      (await w.call('POST', '/runs', { kind: 'dry_run', options: OPTIONS }, cookie)).status,
    ).toBe(404);
    expect(
      (await w.call('POST', '/finish', { teamIds: [crypto.randomUUID()] }, cookie)).status,
    ).toBe(404);
    // Not signed in is still 401.
    expect((await w.call('GET', '', undefined)).status).toBe(401);
    expect(fake.requests).toHaveLength(0);
  });

  it('an owner connects, starts a dry run and reads it; every answer is no-store', async () => {
    const w = await world();
    const cookie = await w.as('owner');
    const connect = await w.call('POST', '/connection', { apiKey: fake.keys.owner }, cookie);
    expect(connect.status).toBe(200);
    expect(connect.headers.get('cache-control')).toBe('no-store');
    const answer = await json(connect);
    expect(answer.connection).toMatchObject({ keyPresent: true, mine: true });
    const started = await w.call('POST', '/runs', { kind: 'dry_run', options: OPTIONS }, cookie);
    expect(started.status).toBe(201);
    expect(started.headers.get('cache-control')).toBe('no-store');
    const { run } = (await json(started)) as { run: { id: string; status: string } };
    expect(run.status).toBe('queued');
    for (const [method, path] of [
      ['GET', ''],
      ['GET', `/runs/${run.id}`],
      ['GET', `/runs/${run.id}/notes`],
    ] as const) {
      const res = await w.call(method, path, undefined, cookie);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('cache-control'), path).toBe('no-store');
    }
    const canceled = await w.call('POST', `/runs/${run.id}/cancel`, undefined, cookie);
    expect(canceled.status).toBe(200);
    expect(((await json(canceled)).run as { status: string }).status).toBe('canceled');
  });

  it('a sign-in older than an hour: connect, an import and finish say sign_in_again and read nothing; a dry run goes on', async () => {
    const w = await world();
    const cookie = await w.as('owner');
    expect((await w.call('POST', '/connection', { apiKey: fake.keys.owner }, cookie)).status).toBe(
      200,
    );
    await ageSession(w.db, cookie);
    const before = fake.requests.length;
    const again = await w.call('POST', '/connection', { apiKey: fake.keys.owner }, cookie);
    expect(again.status).toBe(403);
    expect(await json(again)).toMatchObject({ error: 'sign_in_again' });
    const dryRunId = crypto.randomUUID();
    const imp = await w.call(
      'POST',
      '/runs',
      { kind: 'import', options: OPTIONS, dryRunId },
      cookie,
    );
    expect(imp.status).toBe(403);
    expect(await json(imp)).toMatchObject({ error: 'sign_in_again' });
    const finish = await w.call('POST', '/finish', { teamIds: [crypto.randomUUID()] }, cookie);
    expect(finish.status).toBe(403);
    expect(await json(finish)).toMatchObject({ error: 'sign_in_again' });
    expect(fake.requests.length).toBe(before);
    // A dry run changes nothing: it only needs the key typed earlier.
    expect(
      (await w.call('POST', '/runs', { kind: 'dry_run', options: OPTIONS }, cookie)).status,
    ).toBe(201);
    // Reading and canceling are not guarded.
    expect((await w.call('GET', '', undefined, cookie)).status).toBe(200);
  });

  it('five attempts an hour per person, failed ones included: the sixth is 429 with Retry-After, and asks the source nothing', async () => {
    const w = await world();
    const cookie = await w.as('admin');
    const wrong = `fake_${'0'.repeat(40)}`;
    for (let i = 0; i < 5; i++) {
      const res = await w.call('POST', '/connection', { apiKey: wrong }, cookie);
      expect(res.status, `attempt ${i + 1}`).toBe(422);
    }
    const before = fake.requests.length;
    const sixth = await w.call('POST', '/connection', { apiKey: fake.keys.owner }, cookie);
    expect(sixth.status).toBe(429);
    expect(await json(sixth)).toMatchObject({ error: 'rate_limited' });
    expect(Number(sixth.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(fake.requests.length).toBe(before);
    // Another person has their own five.
    const other = await w.as('owner');
    expect((await w.call('POST', '/connection', { apiKey: fake.keys.owner }, other)).status).toBe(
      200,
    );
  });

  it('no answer holds the key: success, refused, malformed, rate-limited, certificate checks off', async () => {
    const w = await world();
    const cookie = await w.as('admin');
    const key = fake.keys.owner;
    const texts: string[] = [];
    const take = async (res: Response) => {
      texts.push(JSON.stringify([...res.headers]) + (await res.text()));
      return res.status;
    };
    expect(await take(await w.call('POST', '/connection', { apiKey: key }, cookie))).toBe(200);
    // The key under a name that is not expected, next to the real field, as a list, as a number.
    expect(
      await take(await w.call('POST', '/connection', { apiKey: key, [key]: key }, cookie)),
    ).toBe(400);
    expect(await take(await w.call('POST', '/connection', { apiKey: [key] }, cookie))).toBe(400);
    expect(
      await take(await w.call('POST', '/connection', { apiKey: `${key} ${key}` }, cookie)),
    ).toBe(400);
    expect(await take(await w.call('POST', '/connection', `{"apiKey":"${key}`, cookie))).toBe(400);
    expect(await take(await w.call('POST', '/connection', { apiKey: `${key}x` }, cookie))).toBe(
      422,
    );
    // Only the attempts that reach the key check count: three more, and the sixth is refused.
    for (let i = 0; i < 3; i++)
      expect(await take(await w.call('POST', '/connection', { apiKey: `${key}x` }, cookie))).toBe(
        422,
      );
    expect(await take(await w.call('POST', '/connection', { apiKey: key }, cookie))).toBe(429);
    const state = await w.call('GET', '', undefined, cookie);
    expect(await take(state)).toBe(200);
    // Certificate checks off: the key is not sent anywhere and the answer says why.
    const owner = await w.as('owner');
    const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const before = fake.requests.length;
      const res = await w.call('POST', '/connection', { apiKey: key }, owner);
      expect(await take(res)).toBe(503);
      expect(texts[texts.length - 1]).toContain('tls_checks_off');
      expect(fake.requests.length).toBe(before);
      expect(
        await take(await w.call('POST', '/runs', { kind: 'dry_run', options: OPTIONS }, owner)),
      ).toBe(503);
      const stateOff = (await json(await w.call('GET', '', undefined, owner))) as {
        tlsChecksOff: boolean;
      };
      expect(stateOff.tlsChecksOff).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
    }
    for (const text of texts) expect(text).not.toContain(key);
    // And nothing stored holds it in the clear.
    const rows = await w.db.orm
      .select()
      .from(importConnection)
      .where(eq(importConnection.workspaceId, w.f.workspaceId));
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(
      JSON.stringify(
        await w.db.orm.select().from(importRun).where(eq(importRun.workspaceId, w.f.workspaceId)),
      ),
    ).not.toContain(key);
  });

  it('a member and a guest are refused before anything is read, and a token is not a session', async () => {
    const w = await world();
    for (const who of ['member', 'guest'] as const) {
      const cookie = await w.as(who);
      const before = fake.requests.length;
      expect((await w.call('GET', '', undefined, cookie)).status, who).toBe(403);
      expect(
        (await w.call('POST', '/connection', { apiKey: fake.keys.owner }, cookie)).status,
        who,
      ).toBe(403);
      expect(
        (await w.call('POST', '/finish', { teamIds: [crypto.randomUUID()] }, cookie)).status,
        who,
      ).toBe(403);
      expect(fake.requests.length).toBe(before);
    }
    const res = await w.t.request('GET', w.base, undefined, {
      headers: { authorization: 'Bearer tsk_not_a_session_token' },
    });
    expect(res.status).toBe(401);
  });

  it('a body that is not what is expected is 400 with fixed text, a run id that is not an id is 404', async () => {
    const w = await world();
    const cookie = await w.as('owner');
    for (const [path, body] of [
      ['/runs', { kind: 'import', options: OPTIONS, dryRunId: 'nope' }],
      ['/runs', { kind: 'dry_run', options: OPTIONS, extra: 1 }],
      ['/runs', 'not json'],
      ['/finish', { teamIds: [] }],
    ] as const) {
      const res = await w.call('POST', path, body, cookie);
      expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
      expect(await json(res)).toEqual({
        error: 'invalid_input',
        message: 'The request is not valid.',
      });
    }
    expect((await w.call('GET', '/runs/not-an-id', undefined, cookie)).status).toBe(404);
    expect((await w.call('GET', '/runs/not-an-id/notes', undefined, cookie)).status).toBe(404);
    expect((await w.call('POST', '/runs/not-an-id/cancel', undefined, cookie)).status).toBe(404);
    const run = crypto.randomUUID();
    expect(
      (await w.call('GET', `/runs/${run}/notes?cursor=x&bogus=1`, undefined, cookie)).status,
    ).toBe(400);
    expect((await w.call('GET', `/runs/${run}`, undefined, cookie)).status).toBe(404);
  });
});
