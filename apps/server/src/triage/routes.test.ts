import { comment, issue } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openSession } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { newTriageIssue, triageTeam } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[triage/routes.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('triage routes', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await triageTeam(db, f, 'RTE');
    const issueId = await newTriageIssue(db, f, t.team.id);
    const app = createAuthTestApp(db);
    const cookie = async (who: 'owner' | 'admin' | 'member' | 'guest') =>
      (await openSession(db.orm, f.workspaceId, f.members[who].id)).cookie;
    const base = `/api/w/${f.workspaceId}`;
    return {
      db,
      f,
      t,
      app,
      issueId,
      member: await cookie('member'),
      guest: await cookie('guest'),
      action: (id: string = issueId) => `${base}/issues/${id}/triage`,
      counts: `${base}/triage/counts`,
      stateOf: async (id: string = issueId) =>
        (await db.orm.select({ stateId: issue.stateId }).from(issue).where(eq(issue.id, id)))[0]
          ?.stateId,
    };
  }

  it('POST accept answers 200 with a transaction id, never cached, and moves the issue', async () => {
    const s = await setup();

    const res = await s.app.post(s.action(), { action: 'accept' }, { cookie: s.member });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('idempotent-replayed')).toBeNull();
    expect(Number.isInteger(((await res.json()) as { txid: number }).txid)).toBe(true);
    expect(await s.stateOf()).toBe(s.t.stateId('unstarted'));
  });

  it('decline writes its comment; duplicate relates and cancels', async () => {
    const s = await setup();
    const other = await newTriageIssue(s.db, s.f, s.t.team.id, 'Other');

    const declined = await s.app.post(
      s.action(),
      { action: 'decline', comment: 'Out of scope.' },
      { cookie: s.member },
    );
    const duplicated = await s.app.post(
      s.action(other),
      { action: 'duplicate', duplicateOfIssueId: s.issueId },
      { cookie: s.member },
    );

    expect([declined.status, duplicated.status]).toEqual([200, 200]);
    expect(await s.stateOf()).toBe(s.t.stateId('canceled'));
    expect(await s.stateOf(other)).toBe(s.t.stateId('canceled'));
    const comments = await s.db.orm.select().from(comment).where(eq(comment.issueId, s.issueId));
    expect(comments.map((row) => row.body)).toEqual(['Out of scope.']);
  });

  it('the same Idempotency-Key answers the first answer again, marked as a replay', async () => {
    const s = await setup();
    const headers = { 'idempotency-key': `triage-${s.issueId}` };

    const first = await s.app.post(s.action(), { action: 'accept' }, { cookie: s.member, headers });
    const again = await s.app.post(s.action(), { action: 'accept' }, { cookie: s.member, headers });

    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(((await again.json()) as { txid: number }).txid).toBe(
      ((await first.json()) as { txid: number }).txid,
    );
  });

  it('a malformed Idempotency-Key, a bad body and an unknown action are 400 invalid_input', async () => {
    const s = await setup();
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      s.app.post(s.action(), body, { cookie: s.member, headers });

    const results = await Promise.all([
      post({ action: 'accept' }, { 'idempotency-key': 'bad key with spaces' }),
      post({ action: 'snooze' }),
      post({ action: 'accept', stateId: 'nope' }),
      post({ action: 'accept', extra: true }),
      post({ action: 'duplicate' }),
      post({ action: 'decline', comment: '' }),
      post({}),
    ]);

    for (const res of results) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_input');
    }
    expect(await s.stateOf()).toBe(s.t.stateId('triage'));
  });

  it('refusals have the body { error, message }: 403 for a guest, 409 not_in_triage, 404 for an unknown issue', async () => {
    const s = await setup();

    const forbidden = await s.app.post(s.action(), { action: 'accept' }, { cookie: s.guest });
    await s.app.post(s.action(), { action: 'accept' }, { cookie: s.member });
    const late = await s.app.post(s.action(), { action: 'accept' }, { cookie: s.member });
    const unknown = await s.app.post(
      s.action('00000000-0000-4000-8000-000000000000'),
      { action: 'accept' },
      { cookie: s.member },
    );
    const malformed = await s.app.post(
      s.action('not-an-id'),
      { action: 'accept' },
      { cookie: s.member },
    );

    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: string }).error).toBe('forbidden');
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: 'not_in_triage' });
    expect([unknown.status, malformed.status]).toEqual([404, 404]);
  });

  it('PATCH of a guest that moves their own issue out of triage is 403 triage_locked, with the error body and no change', async () => {
    const s = await setup();

    const res = await s.app.request(
      'PATCH',
      `/api/w/${s.f.workspaceId}/issues/${s.issueId}`,
      { stateId: s.t.stateId('backlog') },
      { cookie: s.guest },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'triage_locked' });
    expect(await s.stateOf()).toBe(s.t.stateId('triage'));
  });

  it('GET counts answers { counts }; a guest gets an empty list with 200; no session is 401', async () => {
    const s = await setup();

    const res = await s.app.get(s.counts, { cookie: s.member });
    const guest = await s.app.get(s.counts, { cookie: s.guest });
    const anonymous = await s.app.get(s.counts);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ counts: [{ teamId: s.t.team.id, count: 1 }] });
    expect(guest.status).toBe(200);
    expect(await guest.json()).toEqual({ counts: [] });
    expect(anonymous.status).toBe(401);
  });
});
