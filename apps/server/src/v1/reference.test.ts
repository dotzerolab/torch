// Reference data over /api/v1: the teams, workflow states and labels a token needs to build an issue, and the member
// lookup by exact email. All of it is scoped to the teams the token is listed in, and the lookup never answers an email.
import { member, workflowState } from '@torch/shared/db/schema';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { addMember } from '../test/fixtures.ts';
import { newLabel } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness } from '../test/v1-harness.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[v1/reference.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

/** Every key and every string value of a JSON answer, flattened. */
function everything(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) for (const entry of value) everything(entry, into);
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      into.push(key);
      everything(entry, into);
    }
  } else if (typeof value === 'string') into.push(value);
  return into;
}

describe.skipIf(!databaseUrl)('reference data over /api/v1', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);

  describe('teams', () => {
    it('lists only the account’s teams, by key, with the private flag', async () => {
      const both = await harness.setup({ teamIds: (f) => [f.teams.ops.id, f.teams.eng.id] });
      const eng = await harness.setup();

      const all = await both.call('GET', '/api/v1/teams');
      const one = await eng.call('GET', '/api/v1/teams');

      expect(all.json.teams).toEqual([
        { id: both.f.teams.eng.id, key: 'ENG', name: both.f.teams.eng.name, private: false },
        { id: both.f.teams.ops.id, key: 'OPS', name: 'Operations', private: true },
      ]);
      expect(one.json.teams).toEqual([
        { id: eng.f.teams.eng.id, key: 'ENG', name: eng.f.teams.eng.name, private: false },
      ]);
    });

    it('drops a team the account was removed from on the next call', async () => {
      const s = await harness.setup({ teamIds: (f) => [f.teams.eng.id, f.teams.ops.id] });
      expect((await s.call('GET', '/api/v1/teams')).json.teams).toHaveLength(2);

      await s.db.orm.execute(
        sql`delete from team_member where member_id = ${s.accountId} and team_id = ${s.f.teams.ops.id}`,
      );

      expect(
        (await s.call('GET', '/api/v1/teams')).json.teams.map((t: { key: string }) => t.key),
      ).toEqual(['ENG']);
    });
  });

  describe('workflow states', () => {
    it('lists the states of a listed team in workflow order', async () => {
      const s = await harness.setup();

      const res = await s.call('GET', `/api/v1/teams/${s.f.teams.eng.id}/workflow-states`);

      expect(res.status).toBe(200);
      const states = res.json.states as Array<{ type: string; position: number; teamId: string }>;
      expect(states.map((state) => state.type)).toEqual([
        'triage',
        'backlog',
        'unstarted',
        'started',
        'completed',
        'canceled',
      ]);
      expect(states.map((state) => state.position)).toEqual(
        [...states.map((state) => state.position)].sort((a, b) => a - b),
      );
      expect(new Set(states.map((state) => state.teamId))).toEqual(new Set([s.f.teams.eng.id]));
    });

    it('states of an unlisted team, a private team and a malformed id are all 404', async () => {
      const s = await harness.setup();

      for (const id of [s.f.teams.ops.id, crypto.randomUUID(), 'nonsense']) {
        const res = await s.call('GET', `/api/v1/teams/${id}/workflow-states`);
        expect([res.status, res.json.error], id).toEqual([404, 'not_found']);
      }
    });

    it('archived states appear only with includeArchived=true', async () => {
      const s = await harness.setup();
      await s.db.orm
        .update(workflowState)
        .set({ archivedAt: new Date() })
        .where(eq(workflowState.id, s.f.states.eng.canceled.id));
      const path = `/api/v1/teams/${s.f.teams.eng.id}/workflow-states`;

      const plain = await s.call('GET', path);
      const all = await s.call('GET', path, { query: { includeArchived: 'true' } });

      expect(plain.json.states.map((state: { id: string }) => state.id)).not.toContain(
        s.f.states.eng.canceled.id,
      );
      const archived = all.json.states.find(
        (state: { id: string }) => state.id === s.f.states.eng.canceled.id,
      );
      expect(archived).toMatchObject({ type: 'canceled', archivedAt: expect.any(String) });
    });
  });

  describe('labels', () => {
    it('returns workspace labels and the listed teams’ labels, not another team’s', async () => {
      const s = await harness.setup();
      const workspaceWide = await newLabel(s.db, s.f, 'Everywhere');
      const inEng = await newLabel(s.db, s.f, 'Only ENG', { teamId: s.f.teams.eng.id });
      const inOps = await newLabel(s.db, s.f, 'Only OPS', { teamId: s.f.teams.ops.id });

      const all = await s.call('GET', '/api/v1/labels');
      const forEng = await s.call('GET', '/api/v1/labels', { query: { teamId: s.f.teams.eng.id } });
      const forOps = await s.call('GET', '/api/v1/labels', { query: { teamId: s.f.teams.ops.id } });

      const ids = (answer: { json: { labels: Array<{ id: string }> } }) =>
        answer.json.labels.map((label) => label.id).sort();
      expect(ids(all)).toEqual([workspaceWide.id, inEng.id].sort());
      expect(ids(forEng)).toEqual([workspaceWide.id, inEng.id].sort());
      expect(ids(all)).not.toContain(inOps.id);
      expect([forOps.status, forOps.json.error]).toEqual([404, 'not_found']);
    });

    it('archived labels appear only with includeArchived=true, and a label shows its team and group', async () => {
      const s = await harness.setup();
      const group = await newLabel(s.db, s.f, 'Area', { isGroup: true });
      const child = await newLabel(s.db, s.f, 'Frontend', { parentId: group.id });
      const gone = await newLabel(s.db, s.f, 'Old', { archivedAt: new Date() });

      const plain = await s.call('GET', '/api/v1/labels');
      const all = await s.call('GET', '/api/v1/labels', { query: { includeArchived: 'true' } });

      const idsOf = (answer: { json: { labels: Array<{ id: string }> } }) =>
        answer.json.labels.map((label) => label.id);
      expect(idsOf(plain)).toContain(child.id);
      expect(idsOf(plain)).not.toContain(gone.id);
      expect(idsOf(all)).toContain(gone.id);
      expect(all.json.labels.find((label: { id: string }) => label.id === child.id)).toMatchObject({
        teamId: null,
        parentId: group.id,
        isGroup: false,
      });
    });
  });

  describe('members by email', () => {
    it('a member of a listed team is found by email in any letter case, as { id, name, handle } only', async () => {
      const s = await harness.setup();
      const person = s.f.members.member;

      for (const typed of [person.email, person.email.toUpperCase()]) {
        const res = await s.call('GET', '/api/v1/members', { query: { email: typed } });
        expect(res.status).toBe(200);
        expect(res.json).toEqual({
          members: [{ id: person.id, name: person.name, handle: person.handle }],
        });
      }
    });

    it('a member outside the listed teams, a deactivated one, a service account and an unknown address are all an empty list, with one and the same answer', async () => {
      const s = await harness.setup();
      const outside = await addMember(s.db.orm, s.f.workspaceId, 'member', {
        teamIds: [s.f.teams.ops.id],
      });
      const gone = await addMember(s.db.orm, s.f.workspaceId, 'member', {
        teamIds: [s.f.teams.eng.id],
      });
      await s.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, gone.id));
      const [account] = await s.db.orm.select().from(member).where(eq(member.id, s.accountId));

      const answers = [];
      for (const email of [
        'nobody@example.test',
        outside.email,
        gone.email,
        account?.email ?? '',
        s.f.members.outsider.email,
      ]) {
        const res = await s.call('GET', '/api/v1/members', { query: { email } });
        answers.push({
          status: res.status,
          text: JSON.stringify(res.json),
          type: res.headers.get('content-type'),
          cache: res.headers.get('cache-control'),
        });
      }

      expect(answers[0]).toEqual({
        status: 200,
        text: '{"members":[]}',
        type: expect.stringContaining('application/json'),
        cache: 'no-store',
      });
      for (const answer of answers) expect(answer).toEqual(answers[0]);
    });

    it('no key and no value of the answer holds an email, for a person found and for a miss', async () => {
      const s = await harness.setup();

      const found = await s.call('GET', '/api/v1/members', {
        query: { email: s.f.members.admin.email },
      });
      const miss = await s.call('GET', '/api/v1/members', {
        query: { email: 'nobody@example.test' },
      });

      expect(found.json.members).toHaveLength(1);
      for (const answer of [found, miss]) {
        for (const text of everything(answer.json)) expect(text).not.toContain('@');
        expect(JSON.stringify(answer.json).toLowerCase()).not.toContain('email');
      }
    });

    it('a malformed address is 400 and nothing in the answer holds what was sent', async () => {
      const s = await harness.setup();
      const sent = [
        'not-an-address-at-all',
        'two@@example.test',
        'spaces in@example.test',
        `${'a'.repeat(400)}@example.test`,
      ];

      for (const email of sent) {
        const res = await s.call('GET', '/api/v1/members', { query: { email } });
        expect([res.status, res.json.error], email).toEqual([400, 'invalid_input']);
        const body = JSON.stringify(res.json);
        expect(body).not.toContain(email);
        expect(body).not.toContain(email.slice(0, 12));
      }
    });

    it('a missing address, a repeated one and an unknown parameter are 400, and a repeated address is not echoed', async () => {
      const s = await harness.setup();
      const real = s.f.members.member.email;

      const missing = await s.call('GET', '/api/v1/members');
      const twice = await s.call(
        'GET',
        `/api/v1/members?email=${real}&email=${s.f.members.admin.email}`,
      );
      const other = await s.call('GET', '/api/v1/members', { query: { name: 'Someone' } });

      for (const res of [missing, twice, other]) {
        expect([res.status, res.json.error]).toEqual([400, 'invalid_input']);
      }
      expect(JSON.stringify(twice.json)).not.toContain(real);
      expect(JSON.stringify(twice.json)).not.toContain('@');
    });

    it('a partial address does not match: a prefix, a domain alone, a pattern', async () => {
      const s = await harness.setup();
      const real = s.f.members.member.email;
      const [local = '', domain = ''] = real.split('@');

      for (const email of [
        `${local.slice(0, -1)}@${domain}`,
        `x@${domain}`,
        `${local}@${domain.slice(0, -1)}`,
      ]) {
        const res = await s.call('GET', '/api/v1/members', { query: { email } });
        expect(res.json, email).toEqual({ members: [] });
      }
    });
  });

  it('every refusal seen above is one its operation lists', () => {
    harness.assertRecorded();
  });
});
