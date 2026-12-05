// Issues over /api/v1: create, read one, search and update, as a token sees them. Every call goes through the real
// app and the registry (`createV1Harness`), so each answer is also parsed with its operation's schema.
import {
  event,
  idempotencyKey,
  issue,
  issueLink,
  issueSubscriber,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { archiveIssue } from '../issues/archive.ts';
import type { IssueDto } from '../issues/dto.ts';
import { actorOf, newLabel } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness, type V1Answer } from '../test/v1-harness.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[v1/issues.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('issues over /api/v1', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);
  let counter = 0;
  const key = () => `key-${Date.now()}-${counter++}`;

  const issueOf = (answer: V1Answer): IssueDto => {
    expect(answer.status, JSON.stringify(answer.json)).toBeLessThan(300);
    return answer.json.issue;
  };

  async function created(
    s: Awaited<ReturnType<typeof harness.setup>>,
    over: Record<string, unknown> = {},
  ) {
    return issueOf(
      await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'Made over HTTP', ...over },
        key: key(),
      }),
    );
  }

  /** Puts the updated stamps of a workspace's issues far in the past, so the 10 s settle window does not hide them. */
  async function settle(s: Awaited<ReturnType<typeof harness.setup>>, stamp?: string) {
    await s.db.orm.execute(
      stamp
        ? sql`update issue set updated_at = ${stamp}::timestamptz where workspace_id = ${s.f.workspaceId}`
        : sql`update issue set updated_at = timestamptz '2026-01-01' + (number * interval '1 minute') where workspace_id = ${s.f.workspaceId}`,
    );
  }

  describe('create', () => {
    it('with every field in one call returns the issue with creatorId = the account, externalRefs and labelIds, and no txid', async () => {
      const s = await harness.setup();
      const label = await newLabel(s.db, s.f, 'Integrator label');
      const parent = s.f.issues.eng[0];
      if (!parent) throw new Error('no fixture issue');
      const body = {
        teamId: s.f.teams.eng.id,
        title: 'Everything at once',
        description: 'The full text of the request.',
        stateId: s.f.states.eng.started.id,
        priority: 2,
        estimate: 3,
        assigneeId: s.f.members.member.id,
        labelIds: [label.id],
        dueDate: '2027-01-15',
        parentId: parent.id,
        subscriberIds: [s.f.members.admin.id],
        links: [{ url: 'https://crm.example.test/case/9', title: 'The case' }],
        sortOrder: 5,
        externalRef: { source: 'crm', id: 'case-9', url: 'https://crm.example.test/case/9' },
      };

      const res = await s.call('POST', '/api/v1/issues', { body, key: key() });

      expect(res.status).toBe(201);
      expect(res.replayed).toBe(false);
      expect(Object.keys(res.json)).toEqual(['issue']);
      expect(res.json.issue).toMatchObject({
        identifier: expect.stringMatching(/^ENG-\d+$/),
        title: 'Everything at once',
        description: 'The full text of the request.',
        stateId: s.f.states.eng.started.id,
        priority: 2,
        estimate: 3,
        assigneeId: s.f.members.member.id,
        creatorId: s.accountId,
        parentId: parent.id,
        dueDate: '2027-01-15',
        sortOrder: 5,
        labelIds: [label.id],
        externalRefs: [{ source: 'crm', id: 'case-9', url: 'https://crm.example.test/case/9' }],
      });
      const id = res.json.issue.id as string;
      // The assignee and the person who was asked for follow it; the service account that made it does not.
      const followers = await s.db.orm
        .select({ memberId: issueSubscriber.memberId })
        .from(issueSubscriber)
        .where(eq(issueSubscriber.issueId, id));
      expect(followers.map((row) => row.memberId).sort()).toEqual(
        [s.f.members.member.id, s.f.members.admin.id].sort(),
      );
      const links = await s.db.orm.select().from(issueLink).where(eq(issueLink.issueId, id));
      expect(links).toHaveLength(1);
    });

    it('the same key and body replays: same issue, Idempotent-Replayed true, one number used', async () => {
      const s = await harness.setup();
      const body = { teamId: s.f.teams.eng.id, title: 'Once only' };
      const [before] = await s.db.orm
        .select({ counter: team.issueCounter })
        .from(team)
        .where(eq(team.id, s.f.teams.eng.id));

      const first = await s.call('POST', '/api/v1/issues', { body, key: 'same-key' });
      const again = await s.call('POST', '/api/v1/issues', { body, key: 'same-key' });

      expect(first.status).toBe(201);
      expect(first.replayed).toBe(false);
      expect(again.status).toBe(201);
      expect(again.replayed).toBe(true);
      expect(again.json.issue.id).toBe(first.json.issue.id);
      expect(again.json.issue.identifier).toBe(first.json.issue.identifier);
      const [after] = await s.db.orm
        .select({ counter: team.issueCounter })
        .from(team)
        .where(eq(team.id, s.f.teams.eng.id));
      expect((after?.counter ?? 0) - (before?.counter ?? 0)).toBe(1);
    });

    it('the same key with another body is 422 idempotency_key_reused', async () => {
      const s = await harness.setup();
      const teamId = s.f.teams.eng.id;

      await s.call('POST', '/api/v1/issues', { body: { teamId, title: 'One' }, key: 'reused' });
      const other = await s.call('POST', '/api/v1/issues', {
        body: { teamId, title: 'Two' },
        key: 'reused',
      });

      expect(other.status).toBe(422);
      expect(other.json.error).toBe('idempotency_key_reused');
    });

    it('a create without Idempotency-Key is 400 idempotency_key_required, and a malformed key is 400 invalid_input', async () => {
      const s = await harness.setup();
      const body = { teamId: s.f.teams.eng.id, title: 'No key' };

      const none = await s.call('POST', '/api/v1/issues', { body });
      const bad = await s.call('POST', '/api/v1/issues', { body, key: 'has a space' });

      expect([none.status, none.json.error]).toEqual([400, 'idempotency_key_required']);
      expect([bad.status, bad.json.error]).toEqual([400, 'invalid_input']);
      const rows = await s.db.orm.select().from(issue).where(eq(issue.title, 'No key'));
      expect(rows).toHaveLength(0);
    });

    it('a create into a team the token does not list is 404, a private team it does list is 201', async () => {
      const s = await harness.setup({ teamIds: (f) => [f.teams.ops.id] });

      const hidden = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'Not here' },
        key: key(),
      });
      const listed = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.ops.id, title: 'Here' },
        key: key(),
      });

      expect([hidden.status, hidden.json.error]).toEqual([404, 'not_found']);
      expect(listed.status).toBe(201);
    });

    it('a second create with the same externalRef and a NEW key is 409 external_ref_exists naming the existing issue (after the key window)', async () => {
      const s = await harness.setup();
      const externalRef = { source: 'crm', id: 'case-42' };
      const first = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'Case 42', externalRef },
        key: 'first-try',
      });
      // The 24-hour case: the stored key is gone, the external reference is not.
      await s.db.orm.delete(idempotencyKey).where(eq(idempotencyKey.workspaceId, s.f.workspaceId));

      const retry = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'Case 42', externalRef },
        key: 'a-later-key',
      });

      expect([retry.status, retry.json.error]).toEqual([409, 'external_ref_exists']);
      expect(retry.json.details).toEqual({
        issueId: first.json.issue.id,
        identifier: first.json.issue.identifier,
      });
      const count = await s.db.orm
        .select()
        .from(issue)
        .where(and(eq(issue.workspaceId, s.f.workspaceId), eq(issue.title, 'Case 42')));
      expect(count).toHaveLength(1);
    });

    it('refuses what the session API refuses: an unknown field, an assignee who does not exist, a bad date', async () => {
      const s = await harness.setup();
      const teamId = s.f.teams.eng.id;
      const outsider = s.f.members.outsider.id;
      const nobody = crypto.randomUUID();

      const unknown = await s.call('POST', '/api/v1/issues', {
        body: { teamId, title: 'x', creatorId: outsider },
        key: key(),
      });
      const assignee = await s.call('POST', '/api/v1/issues', {
        body: { teamId, title: 'x', assigneeId: nobody },
        key: key(),
      });
      const date = await s.call('POST', '/api/v1/issues', {
        body: { teamId, title: 'x', dueDate: '2027-02-31' },
        key: key(),
      });

      expect([unknown.status, unknown.json.error]).toEqual([400, 'invalid_input']);
      expect(unknown.json.message).toContain('creatorId');
      expect([assignee.status, assignee.json.error]).toEqual([422, 'invalid_reference']);
      expect([date.status, date.json.error]).toEqual([400, 'invalid_input']);
    });
  });

  describe('read one', () => {
    it('finds an issue by uuid and by identifier, with the description, and 404 for another team’s issue', async () => {
      const s = await harness.setup();
      const made = await created(s, { description: 'Body text' });
      const ops = s.f.issues.ops[0];
      if (!ops) throw new Error('no ops issue');

      const byId = await s.call('GET', `/api/v1/issues/${made.id}`);
      const byIdentifier = await s.call('GET', `/api/v1/issues/${made.identifier}`);
      const other = await s.call('GET', `/api/v1/issues/${ops.id}`);
      const otherByIdentifier = await s.call('GET', `/api/v1/issues/OPS-${ops.number}`);
      const nowhere = await s.call('GET', '/api/v1/issues/00000000-0000-4000-8000-000000000000');

      expect(byId.status).toBe(200);
      expect(byId.json.issue).toMatchObject({ id: made.id, description: 'Body text' });
      expect(byIdentifier.json.issue.id).toBe(made.id);
      for (const answer of [other, otherByIdentifier, nowhere]) {
        expect([answer.status, answer.json.error]).toEqual([404, 'not_found']);
      }
      // A hidden issue and one that does not exist answer with the very same body.
      expect(other.json).toEqual(nowhere.json);
      expect(otherByIdentifier.json).toEqual(nowhere.json);
    });

    it('a token that lists only OPS reads OPS and gets 404 for the public ENG team', async () => {
      const s = await harness.setup({ teamIds: (f) => [f.teams.ops.id] });
      const [inEng, inOps] = [s.f.issues.eng[0], s.f.issues.ops[0]];
      if (!inEng || !inOps) throw new Error('no fixture issues');

      expect((await s.call('GET', `/api/v1/issues/${inOps.id}`)).status).toBe(200);
      expect((await s.call('GET', `/api/v1/issues/${inEng.id}`)).status).toBe(404);
      expect((await s.call('GET', `/api/v1/issues/ENG-${inEng.number}`)).status).toBe(404);
    });
  });

  describe('search', () => {
    it('GET /issues?externalRef=src:42 finds it, and an unknown ref is an empty list', async () => {
      const s = await harness.setup();
      const made = await created(s, { externalRef: { source: 'helpdesk', id: '42' } });

      const found = await s.call('GET', '/api/v1/issues', {
        query: { externalRef: 'helpdesk:42' },
      });
      const missing = await s.call('GET', '/api/v1/issues', {
        query: { externalRef: 'helpdesk:43' },
      });
      const malformed = await s.call('GET', '/api/v1/issues', {
        query: { externalRef: 'nocolon' },
      });

      expect(found.json.issues.map((entry: IssueDto) => entry.id)).toEqual([made.id]);
      expect(found.json.nextCursor).toBeNull();
      expect(missing.json).toEqual({ issues: [], nextCursor: null });
      expect([malformed.status, malformed.json.error]).toEqual([400, 'invalid_input']);
    });

    it('lists only the token’s teams, never another team’s issues, and an unlisted teamId is 404', async () => {
      const s = await harness.setup();
      await settle(s);

      const all = await s.call('GET', '/api/v1/issues', { query: { limit: '100' } });
      const ops = await s.call('GET', '/api/v1/issues', { query: { teamId: s.f.teams.ops.id } });

      expect(all.status).toBe(200);
      const teams = new Set(all.json.issues.map((entry: IssueDto) => entry.teamId));
      expect([...teams]).toEqual([s.f.teams.eng.id]);
      expect(all.json.issues).toHaveLength(s.f.issues.eng.length);
      expect([ops.status, ops.json.error]).toEqual([404, 'not_found']);
    });

    it('updatedAfter pages with the settle window and never repeats', async () => {
      const s = await harness.setup();
      for (let index = 0; index < 5; index++) await created(s, { title: `Paged ${index}` });
      const fresh = await s.call('GET', '/api/v1/issues', { query: { limit: '100' } });
      // A row written moments ago is inside the settle window: not listed yet (it would be missed if it were).
      expect(fresh.json.issues.map((entry: IssueDto) => entry.title)).not.toContain('Paged 0');

      // Half of them share one stamp, so the cursor has to break ties by id.
      await settle(s, '2026-02-01T00:00:00.000000Z');
      await s.db.orm.execute(
        sql`update issue set updated_at = timestamptz '2026-03-01' where workspace_id = ${s.f.workspaceId} and number % 2 = 0`,
      );
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await s.call('GET', '/api/v1/issues', {
          query: { teamId: s.f.teams.eng.id, limit: '3', ...(cursor ? { cursor } : {}) },
        });
        expect(page.status, JSON.stringify(page.json)).toBe(200);
        seen.push(...page.json.issues.map((entry: IssueDto) => entry.id));
        cursor = page.json.nextCursor ?? undefined;
        pages++;
      } while (cursor);

      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).toHaveLength(8);
      expect(pages).toBe(3);

      const newer = await s.call('GET', '/api/v1/issues', {
        query: { updatedAfter: '2026-02-15T00:00:00Z', limit: '100' },
      });
      expect(newer.json.issues.length).toBeGreaterThan(0);
      for (const entry of newer.json.issues) {
        expect(Date.parse(entry.updatedAt)).toBeGreaterThan(Date.parse('2026-02-15T00:00:00Z'));
      }
    });

    it('hides archived issues unless includeArchived=true, and adds the description only with include=description', async () => {
      const s = await harness.setup();
      const made = await created(s, { description: 'Text' });
      await archiveIssue(s.db.orm, await actorOf(s.db, s.f, 'owner'), made.id);
      await settle(s);

      const plain = await s.call('GET', '/api/v1/issues', { query: { limit: '100' } });
      const withArchived = await s.call('GET', '/api/v1/issues', {
        query: { limit: '100', includeArchived: 'true', include: 'description' },
      });

      expect(plain.json.issues.map((entry: IssueDto) => entry.id)).not.toContain(made.id);
      const row = withArchived.json.issues.find((entry: IssueDto) => entry.id === made.id);
      expect(row).toMatchObject({ description: 'Text', archivedAt: expect.any(String) });
      for (const entry of plain.json.issues) expect(entry).not.toHaveProperty('description');
    });

    it('limit 101 is 400, and so are a limit that is not a number, an unknown parameter and one given twice', async () => {
      const s = await harness.setup();

      const queries: Record<string, string>[] = [
        { limit: '101' },
        { limit: '0' },
        { limit: 'many' },
        { lmit: '5' },
      ];
      for (const query of queries) {
        const res = await s.call('GET', '/api/v1/issues', { query });
        expect([res.status, res.json.error], JSON.stringify(query)).toEqual([400, 'invalid_input']);
      }
      const twice = await s.call('GET', '/api/v1/issues?limit=1&limit=2');
      expect([twice.status, twice.json.error]).toEqual([400, 'invalid_input']);
    });
  });

  describe('update', () => {
    it('another account in the same team reads an issue but cannot change it: the creator is the account, not the team', async () => {
      const s = await harness.setup();
      const made = await created(s);
      const second = await makeServiceToken(s.db, s.f, { teamIds: [s.f.teams.eng.id] });
      const asSecond = s.as(second.secret);

      const read = await asSecond('GET', `/api/v1/issues/${made.id}`);
      const change = await asSecond('PATCH', `/api/v1/issues/${made.id}`, {
        body: { title: 'Not yours' },
        key: key(),
      });
      const mine = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { title: 'Mine' },
        key: key(),
      });

      expect(read.status).toBe(200);
      expect([change.status, change.json.error]).toEqual([403, 'forbidden']);
      expect(mine.json.issue.title).toBe('Mine');
    });

    it('PATCH of its own issue is 200 with the issue read after the commit; of an issue a person created is 403', async () => {
      const s = await harness.setup();
      const made = await created(s);
      const personsIssue = s.f.issues.eng[0];
      if (!personsIssue) throw new Error('no fixture issue');

      const own = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { title: 'Renamed', priority: 1 },
        key: key(),
      });
      const byIdentifier = await s.call('PATCH', `/api/v1/issues/${made.identifier}`, {
        body: { description: 'Now with text' },
        key: key(),
      });
      const foreign = await s.call('PATCH', `/api/v1/issues/${personsIssue.id}`, {
        body: { title: 'Hijacked' },
        key: key(),
      });

      expect(own.status).toBe(200);
      expect(own.json.issue).toMatchObject({ id: made.id, title: 'Renamed', priority: 1 });
      expect(Object.keys(own.json)).toEqual(['issue']);
      expect(byIdentifier.json.issue).toMatchObject({ id: made.id, description: 'Now with text' });
      expect([foreign.status, foreign.json.error]).toEqual([403, 'forbidden']);
      const [row] = await s.db.orm.select().from(issue).where(eq(issue.id, personsIssue.id));
      expect(row?.title).toBe(personsIssue.title);
    });

    it('PATCH replays with Idempotent-Replayed true and writes once; a different body under the same key is 422', async () => {
      const s = await harness.setup();
      const made = await created(s);
      const body = { title: 'Changed once' };

      const first = await s.call('PATCH', `/api/v1/issues/${made.id}`, { body, key: 'patch-key' });
      const again = await s.call('PATCH', `/api/v1/issues/${made.id}`, { body, key: 'patch-key' });
      const other = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { title: 'Something else' },
        key: 'patch-key',
      });

      expect(first.replayed).toBe(false);
      expect([again.status, again.replayed]).toEqual([200, true]);
      expect(again.json.issue.title).toBe('Changed once');
      expect([other.status, other.json.error]).toEqual([422, 'idempotency_key_reused']);
      const updates = await s.db.orm
        .select()
        .from(event)
        .where(and(eq(event.subjectId, made.id), eq(event.type, 'issue.updated')));
      expect(updates).toHaveLength(1);
    });

    it('PATCH without a key is 400, an empty body is 400, and an unknown or protected field is 400', async () => {
      const s = await harness.setup();
      const made = await created(s);

      const noKey = await s.call('PATCH', `/api/v1/issues/${made.id}`, { body: { title: 'x' } });
      const empty = await s.call('PATCH', `/api/v1/issues/${made.id}`, { body: {}, key: key() });
      const protectedField = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { creatorId: s.f.members.owner.id },
        key: key(),
      });

      expect(noKey.json.error).toBe('idempotency_key_required');
      expect([empty.status, empty.json.error]).toEqual([400, 'invalid_input']);
      expect([protectedField.status, protectedField.json.error]).toEqual([400, 'invalid_input']);
    });

    it('PATCH of an archived issue is 409 issue_archived', async () => {
      const s = await harness.setup();
      const made = await created(s);
      await archiveIssue(s.db.orm, await actorOf(s.db, s.f, 'owner'), made.id);

      const res = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { title: 'Too late' },
        key: key(),
      });

      expect([res.status, res.json.error]).toEqual([409, 'issue_archived']);
    });

    it('an account that lost the team gets 404 on its own issue, to read and to change', async () => {
      const s = await harness.setup();
      const made = await created(s);
      await s.db.orm.delete(teamMember).where(eq(teamMember.memberId, s.accountId));

      const read = await s.call('GET', `/api/v1/issues/${made.id}`);
      const patch = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { title: 'Still mine?' },
        key: key(),
      });

      expect([read.status, read.json.error]).toEqual([404, 'not_found']);
      expect([patch.status, patch.json.error]).toEqual([404, 'not_found']);
    });

    it('changes the state, the assignee and the labels in one call, and refuses a state of another team', async () => {
      const s = await harness.setup();
      const made = await created(s);
      const label = await newLabel(s.db, s.f, 'Added later');

      const ok = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: {
          stateId: s.f.states.eng.completed.id,
          assigneeId: s.f.members.member.id,
          addLabelIds: [label.id],
        },
        key: key(),
      });
      const wrongState = await s.call('PATCH', `/api/v1/issues/${made.id}`, {
        body: { stateId: s.f.states.ops.started.id },
        key: key(),
      });

      expect(ok.json.issue).toMatchObject({
        stateId: s.f.states.eng.completed.id,
        assigneeId: s.f.members.member.id,
        labelIds: [label.id],
        completedAt: expect.any(String),
      });
      expect([wrongState.status, wrongState.json.error]).toEqual([400, 'invalid_state']);
    });
  });

  it('every refusal seen above is one its operation lists', () => {
    harness.assertRecorded();
  });
});
