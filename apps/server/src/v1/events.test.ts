// The event feed over /api/v1: `GET /events?after=<cursor>`. The reader (events/read.ts) is tested on its own; here is
// what the route adds: the five issue event types and nothing else, the envelope for its refusals, and the scrub of
// `data` so that an event of a team the token can see never names a team, an identifier or an issue it cannot.
import { event, eventSequence, issue } from '@torch/shared/db/schema';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment, editComment } from '../comments/service.ts';
import { encodeEventCursor, readEvents } from '../events/read.ts';
import { addRelation } from '../issues/relations.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { loadClientActor } from '../permissions/load-actor.ts';
import { addMember } from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness, type V1Answer } from '../test/v1-harness.ts';
import { createServiceTokenAuth } from './auth.ts';
import { V1_EVENT_TYPES } from './feed.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[v1/events.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

type Setup = Awaited<ReturnType<ReturnType<typeof createV1Harness>['setup']>>;
type Wire = {
  id: string;
  type: string;
  cursor: string;
  teamId: string | null;
  actor: { id: string | null; kind: string; client: string; name: string | null };
  subject: { type: string; id: string; identifier: string | null };
  // biome-ignore lint/suspicious/noExplicitAny: event data is JSON that the tests read field by field
  data: any;
};

describe.skipIf(!databaseUrl)('the event feed over /api/v1', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);
  let counter = 0;
  const key = () => `feed-${Date.now()}-${counter++}`;

  const eventsOf = (answer: V1Answer): Wire[] => {
    expect(answer.status, JSON.stringify(answer.json)).toBe(200);
    return answer.json.events;
  };

  /** Inserts rows the way the recorders do (one transaction; the trigger numbers them as it commits). */
  async function insertEvents(
    s: Setup,
    rows: Array<{
      type?: string;
      teamId: string;
      data?: Record<string, unknown>;
      actorId?: string | null;
      subjectId?: string;
    }>,
  ) {
    const subject = s.f.issues.eng[0];
    if (!subject) throw new Error('no fixture issue');
    await s.db.orm.insert(event).values(
      rows.map((row) => ({
        workspaceId: s.f.workspaceId,
        teamId: row.teamId,
        type: row.type ?? 'issue.updated',
        version: 1,
        actorId: row.actorId === undefined ? s.f.members.owner.id : row.actorId,
        client: 'web' as const,
        subjectType: 'issue',
        subjectId: row.subjectId ?? subject.id,
        data: row.data ?? { identifier: `ENG-${subject.number}`, number: subject.number },
      })),
    );
  }

  describe('what the feed shows', () => {
    it('a create through v1 appears with actor.client "api", actor.kind "service", subject.identifier and data.externalRefs', async () => {
      const s = await harness.setup();
      const made = await s.call('POST', '/api/v1/issues', {
        body: {
          teamId: s.f.teams.eng.id,
          title: 'Seen in the feed',
          externalRef: { source: 'crm', id: 'case-1' },
        },
        key: key(),
      });

      const events = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'issue.created',
        version: 1,
        teamId: s.f.teams.eng.id,
        workspaceId: s.f.workspaceId,
        actor: { id: s.accountId, kind: 'service', client: 'api', name: 'Test integrator' },
        subject: {
          type: 'issue',
          id: made.json.issue.id,
          identifier: made.json.issue.identifier,
        },
      });
      expect(events[0]?.data.externalRefs).toEqual([{ source: 'crm', id: 'case-1', url: null }]);
      expect(events[0]?.data.issue.title).toBe('Seen in the feed');
    });

    it('an update by a person in the web appears with client "web" and the person as actor', async () => {
      const s = await harness.setup();
      const target = s.f.issues.eng[0];
      if (!target) throw new Error('no fixture issue');
      const owner = await actorOf(s.db, s.f, 'owner');
      await updateIssue(s.db.orm, owner, target.id, { title: 'Changed in the web', priority: 1 });

      const events = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(events.map((entry) => entry.type)).toEqual(['issue.updated']);
      expect(events[0]).toMatchObject({
        actor: {
          id: s.f.members.owner.id,
          kind: 'person',
          client: 'web',
          name: s.f.members.owner.name,
        },
        subject: { identifier: `ENG-${target.number}` },
      });
      expect(Object.keys(events[0]?.data.changes).sort()).toEqual(['priority', 'title']);
    });

    it('state changes, assignments and archives arrive as their own types next to issue.updated', async () => {
      const s = await harness.setup();
      const target = s.f.issues.eng[0];
      if (!target) throw new Error('no fixture issue');
      const owner = await actorOf(s.db, s.f, 'owner');
      await updateIssue(s.db.orm, owner, target.id, {
        stateId: s.f.states.eng.completed.id,
        assigneeId: s.f.members.member.id,
      });

      const events = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(events.map((entry) => entry.type).sort()).toEqual([
        'issue.assigned',
        'issue.state_changed',
        'issue.updated',
      ]);
      expect(new Set(events.map((entry) => entry.type))).toEqual(
        new Set(['issue.assigned', 'issue.state_changed', 'issue.updated']),
      );
    });

    it('comment.created never appears, even after a comment is written in the web, and types=comment.created is 400', async () => {
      const s = await harness.setup();
      const target = s.f.issues.eng[0];
      if (!target) throw new Error('no fixture issue');
      const owner = await actorOf(s.db, s.f, 'owner');
      const commented = await createComment(s.db.orm, owner, target.id, { body: 'A remark' });
      expect(commented.ok).toBe(true);
      const stored = await s.db.orm
        .select()
        .from(event)
        .where(eq(event.workspaceId, s.f.workspaceId));
      // The event exists in the outbox; the feed of v1 does not carry it.
      expect(stored.map((row) => row.type)).toContain('comment.created');

      const feed = eventsOf(await s.call('GET', '/api/v1/events'));
      const asked = await s.call('GET', '/api/v1/events', { query: { types: 'comment.created' } });
      const mixed = await s.call('GET', '/api/v1/events', {
        query: { types: 'issue.created,comment.created' },
      });

      expect(feed.map((entry) => entry.type)).not.toContain('comment.created');
      expect(feed).toEqual([]);
      for (const answer of [asked, mixed]) {
        expect([answer.status, answer.json.error]).toEqual([400, 'invalid_input']);
      }
    });

    it('comment.edited never appears in the feed and types=comment.edited is 400', async () => {
      const s = await harness.setup();
      const target = s.f.issues.eng[0];
      if (!target) throw new Error('no fixture issue');
      const owner = await actorOf(s.db, s.f, 'owner');
      const commented = await createComment(s.db.orm, owner, target.id, { body: 'A remark' });
      if (!commented.ok) throw new Error('comment refused');
      expect((await editComment(s.db.orm, owner, commented.value.id, { body: 'Changed' })).ok).toBe(
        true,
      );
      const stored = await s.db.orm
        .select()
        .from(event)
        .where(eq(event.workspaceId, s.f.workspaceId));
      expect(stored.map((row) => row.type)).toContain('comment.edited');

      const feed = eventsOf(await s.call('GET', '/api/v1/events'));
      const asked = await s.call('GET', '/api/v1/events', { query: { types: 'comment.edited' } });

      expect(feed).toEqual([]);
      expect([asked.status, asked.json.error]).toEqual([400, 'invalid_input']);
    });

    it('only the five issue types are in V1_EVENT_TYPES, and types filters', async () => {
      expect([...V1_EVENT_TYPES]).toEqual([
        'issue.created',
        'issue.updated',
        'issue.state_changed',
        'issue.assigned',
        'issue.archived',
      ]);
      const s = await harness.setup();
      const target = s.f.issues.eng[0];
      if (!target) throw new Error('no fixture issue');
      const owner = await actorOf(s.db, s.f, 'owner');
      await updateIssue(s.db.orm, owner, target.id, { stateId: s.f.states.eng.started.id });
      await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'New' },
        key: key(),
      });

      const created = eventsOf(
        await s.call('GET', '/api/v1/events', { query: { types: 'issue.created' } }),
      );
      const both = eventsOf(
        await s.call('GET', '/api/v1/events', {
          query: { types: 'issue.state_changed,issue.created,issue.created' },
        }),
      );

      expect(created.map((entry) => entry.type)).toEqual(['issue.created']);
      expect(both.map((entry) => entry.type)).toEqual(['issue.state_changed', 'issue.created']);
      for (const bad of ['', ',', 'issue.created,', 'ISSUE.CREATED', 'issue.deleted']) {
        const answer = await s.call('GET', '/api/v1/events', { query: { types: bad } });
        expect(answer.status, JSON.stringify(bad)).toBe(400);
      }
    });
  });

  describe('paging', () => {
    it('limit and nextCursor walk a 250-event log in pages of 100 with no repeat', async () => {
      const s = await harness.setup();
      await insertEvents(
        s,
        Array.from({ length: 250 }, () => ({ teamId: s.f.teams.eng.id })),
      );

      const seen: string[] = [];
      const sizes: number[] = [];
      let cursor: string | undefined;
      for (let round = 0; round < 5; round++) {
        const answer = await s.call('GET', '/api/v1/events', {
          query: cursor ? { after: cursor } : {},
        });
        const events = eventsOf(answer);
        sizes.push(events.length);
        seen.push(...events.map((entry) => entry.id));
        cursor = answer.json.nextCursor;
        if (!answer.json.hasMore) break;
      }

      expect(sizes).toEqual([100, 100, 50]);
      expect(seen).toHaveLength(250);
      expect(new Set(seen).size).toBe(250);
    });

    it('a smaller limit pages the same log, an empty page keeps the cursor, and limit 201 and 0 are 400', async () => {
      const s = await harness.setup();
      await insertEvents(
        s,
        Array.from({ length: 5 }, () => ({ teamId: s.f.teams.eng.id })),
      );

      const first = await s.call('GET', '/api/v1/events', { query: { limit: '2' } });
      const second = await s.call('GET', '/api/v1/events', {
        query: { limit: '2', after: first.json.nextCursor },
      });
      const third = await s.call('GET', '/api/v1/events', {
        query: { limit: '2', after: second.json.nextCursor },
      });
      const empty = await s.call('GET', '/api/v1/events', {
        query: { after: third.json.nextCursor },
      });

      expect([first.json.hasMore, second.json.hasMore, third.json.hasMore]).toEqual([
        true,
        true,
        false,
      ]);
      expect(
        [first, second, third].flatMap((answer) => answer.json.events).map((e: Wire) => e.id),
      ).toHaveLength(5);
      expect(empty.json.events).toEqual([]);
      expect(empty.json.nextCursor).toBe(third.json.nextCursor);
      for (const limit of ['201', '0', 'x']) {
        const refused = await s.call('GET', '/api/v1/events', { query: { limit } });
        expect([refused.status, refused.json.error], limit).toEqual([400, 'invalid_input']);
      }
    });

    it('after=latest answers nothing and the cursor of now; a create after it returns exactly that event', async () => {
      const s = await harness.setup();
      await insertEvents(s, [{ teamId: s.f.teams.eng.id }, { teamId: s.f.teams.eng.id }]);

      const latest = await s.call('GET', '/api/v1/events', { query: { after: 'latest' } });
      expect(latest.json.events).toEqual([]);
      expect(latest.json.hasMore).toBe(false);
      const made = await s.call('POST', '/api/v1/issues', {
        body: { teamId: s.f.teams.eng.id, title: 'After latest' },
        key: key(),
      });
      const next = await s.call('GET', '/api/v1/events', {
        query: { after: latest.json.nextCursor },
      });

      const events = eventsOf(next);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'issue.created',
        subject: { id: made.json.issue.id },
      });
    });

    it('a malformed cursor is 400, and so is a cursor given twice', async () => {
      const s = await harness.setup();

      for (const after of ['nonsense', '!!!', 'djE6MQ==x', 'v1:1']) {
        const answer = await s.call('GET', '/api/v1/events', { query: { after } });
        expect([answer.status, answer.json.error], after).toEqual([400, 'invalid_input']);
      }
      const twice = await s.call('GET', '/api/v1/events?after=latest&after=latest');
      expect(twice.status).toBe(400);
    });

    it('410 cursor_expired below pruned_through, in the envelope with the re-sync message; no cursor starts at the oldest kept', async () => {
      const s = await harness.setup();
      await insertEvents(
        s,
        Array.from({ length: 6 }, () => ({ teamId: s.f.teams.eng.id })),
      );
      await s.db.orm
        .update(eventSequence)
        .set({ prunedThrough: 4 })
        .where(eq(eventSequence.workspaceId, s.f.workspaceId));

      const expired = await s.call('GET', '/api/v1/events', {
        query: { after: encodeEventCursor(2) },
      });
      const atEdge = await s.call('GET', '/api/v1/events', {
        query: { after: encodeEventCursor(4) },
      });
      const fromStart = await s.call('GET', '/api/v1/events');

      expect([expired.status, expired.json.error]).toEqual([410, 'cursor_expired']);
      expect(expired.json.message).toBe(
        'The cursor is older than the events that are kept. Read the issues again and start from after=latest.',
      );
      expect(Object.keys(expired.json).sort()).toEqual(['error', 'message']);
      expect(expired.headers.get('cache-control')).toBe('no-store');
      expect(eventsOf(atEdge)).toHaveLength(2);
      expect(eventsOf(fromStart)).toHaveLength(2);
    });

    it('an unlisted teamId filter is 404, a listed one narrows the feed', async () => {
      const s = await harness.setup();
      await insertEvents(s, [{ teamId: s.f.teams.eng.id }]);

      const hidden = await s.call('GET', '/api/v1/events', { query: { teamId: s.f.teams.ops.id } });
      const listed = await s.call('GET', '/api/v1/events', { query: { teamId: s.f.teams.eng.id } });

      expect([hidden.status, hidden.json.error]).toEqual([404, 'not_found']);
      expect(eventsOf(listed)).toHaveLength(1);
    });
  });

  describe('who sees what', () => {
    it('a token sees no event of an unlisted team, and none of a team it was removed from, while its cursor still advances', async () => {
      const s = await harness.setup({ teamIds: (f) => [f.teams.eng.id, f.teams.ops.id] });
      const owner = await actorOf(s.db, s.f, 'owner');
      const [inEng, inOps] = [s.f.issues.eng[0], s.f.issues.ops[0]];
      if (!inEng || !inOps) throw new Error('no fixture issues');
      await updateIssue(s.db.orm, owner, inEng.id, { title: 'ENG change' });
      await updateIssue(s.db.orm, owner, inOps.id, { title: 'OPS change' });
      const onlyEng = await harness.setup({ teamIds: (f) => [f.teams.eng.id] });
      const target = onlyEng.f.issues.ops[0];
      if (!target) throw new Error('no ops issue');
      await updateIssue(onlyEng.db.orm, await actorOf(onlyEng.db, onlyEng.f, 'owner'), target.id, {
        title: 'Hidden change',
      });

      const both = eventsOf(await s.call('GET', '/api/v1/events'));
      const hiddenOps = await onlyEng.call('GET', '/api/v1/events');

      expect(both.map((entry) => entry.teamId).sort()).toEqual(
        [s.f.teams.eng.id, s.f.teams.ops.id].sort(),
      );
      expect(eventsOf(hiddenOps)).toEqual([]);
      // The cursor still moved past the event it may not see: the next poll starts after it.
      expect(decodeCursorNumber(hiddenOps.json.nextCursor)).toBeGreaterThan(0);

      // The account loses ENG and OPS: what it saw before is gone from its feed, the cursor still advances.
      await s.db.orm.execute(sql`delete from team_member where member_id = ${s.accountId}`);
      const afterLoss = await s.call('GET', '/api/v1/events');
      expect(eventsOf(afterLoss)).toEqual([]);
      expect(afterLoss.json.nextCursor).toBe(both.length > 0 ? both.at(-1)?.cursor : undefined);
    });

    it('an actor the token may not see has no name, but the events still say whether it was a person', async () => {
      const s = await harness.setup();
      const target = s.f.issues.eng[0];
      if (!target) throw new Error('no fixture issue');
      // An admin who belongs to no team: the token's account shares no team with them.
      const stranger = await addMember(s.db.orm, s.f.workspaceId, 'admin');
      await updateIssue(s.db.orm, await actorOf2(s, stranger.id), target.id, {
        title: 'Changed by someone the token cannot see',
      });

      const events = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(events).toHaveLength(1);
      expect(events[0]?.actor).toMatchObject({
        id: stranger.id,
        kind: 'person',
        client: 'web',
        name: null,
      });
      expect(JSON.stringify(events[0])).not.toContain(stranger.name);
    });
  });

  describe('the scrub of data', () => {
    it('hidden team ids, keys and identifiers, and issue ids of hidden teams, become null; visible ones stay', async () => {
      const s = await harness.setup();
      const hiddenIssue = s.f.issues.ops[0];
      const shownIssue = s.f.issues.eng[1];
      if (!hiddenIssue || !shownIssue) throw new Error('no fixture issues');
      const engId = s.f.teams.eng.id;
      const opsId = s.f.teams.ops.id;
      await insertEvents(s, [
        {
          teamId: engId,
          data: {
            identifier: `ENG-${shownIssue.number}`,
            number: shownIssue.number,
            // As if the issue had come from the private team, or pointed at it.
            changes: {
              teamId: { before: opsId, after: engId },
              parentId: { before: hiddenIssue.id, after: shownIssue.id },
              relatedIssueId: hiddenIssue.id,
              movedFrom: `OPS-${hiddenIssue.number}`,
              movedTo: `ENG-${shownIssue.number}`,
              teamKey: 'OPS',
            },
            issue: { teamId: opsId, title: `OPS-${hiddenIssue.number}`, relatedTeamId: opsId },
            list: [opsId, engId, hiddenIssue.id, 'plain text', 7, null, true],
            externalRefs: [{ source: 'crm', id: opsId, url: null }],
          },
        },
      ]);

      const [shown] = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(shown?.data.changes).toEqual({
        teamId: { before: null, after: engId },
        parentId: { before: null, after: shownIssue.id },
        relatedIssueId: null,
        movedFrom: null,
        movedTo: `ENG-${shownIssue.number}`,
        teamKey: null,
      });
      // Free text is the issue's own and stays, even when it looks like a hidden identifier; ids of hidden teams go.
      expect(shown?.data.issue).toEqual({
        teamId: null,
        title: `OPS-${hiddenIssue.number}`,
        relatedTeamId: null,
      });
      expect(shown?.data.list).toEqual([null, engId, null, 'plain text', 7, null, true]);
      expect(shown?.data.externalRefs).toEqual([{ source: 'crm', id: null, url: null }]);
      expect(shown?.subject.identifier).toBe(`ENG-${shownIssue.number}`);
      const text = JSON.stringify(shown);
      expect(text).not.toContain(opsId);
      expect(text).not.toContain(hiddenIssue.id);
      expect(text).not.toContain('"OPS"');
    });

    it('a subject identifier of a hidden team is null too', async () => {
      const s = await harness.setup();
      const hidden = s.f.issues.ops[0];
      if (!hidden) throw new Error('no ops issue');
      await insertEvents(s, [
        {
          teamId: s.f.teams.eng.id,
          data: { identifier: `OPS-${hidden.number}`, number: hidden.number },
        },
      ]);

      const [shown] = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(shown?.subject.identifier).toBeNull();
      expect(shown?.data.identifier).toBeNull();
    });

    it('a token that lists both teams sees every reference as it is', async () => {
      const s = await harness.setup({ teamIds: (f) => [f.teams.eng.id, f.teams.ops.id] });
      const hidden = s.f.issues.ops[0];
      if (!hidden) throw new Error('no ops issue');
      await insertEvents(s, [
        {
          teamId: s.f.teams.eng.id,
          data: { identifier: 'ENG-1', number: 1, changes: { parentId: { after: hidden.id } } },
        },
      ]);

      const [shown] = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(shown?.data.changes.parentId.after).toBe(hidden.id);
    });

    it('real changes: a parent and a relation in a private team the token cannot see leave no id of it in the feed', async () => {
      const s = await harness.setup();
      const inEng = s.f.issues.eng[0];
      const inOps = s.f.issues.ops[0];
      if (!inEng || !inOps) throw new Error('no fixture issues');
      const owner = await actorOf(s.db, s.f, 'owner');
      expect(await updateIssue(s.db.orm, owner, inEng.id, { parentId: inOps.id })).toMatchObject({
        ok: true,
      });
      expect(
        await addRelation(s.db.orm, owner, inEng.id, { relatedIssueId: inOps.id, type: 'related' }),
      ).toMatchObject({ ok: true });

      const events = eventsOf(await s.call('GET', '/api/v1/events'));

      expect(events.length).toBeGreaterThanOrEqual(2);
      const text = JSON.stringify(events);
      expect(text).not.toContain(inOps.id);
      expect(text).not.toContain(s.f.teams.ops.id);
      expect(text).not.toContain(`OPS-${inOps.number}`);
      const parentChange = events.find((entry) => entry.data.changes?.parentId)?.data.changes
        .parentId;
      expect(parentChange).toEqual({ before: null, after: null });
    });

    it('the shaper runs inside the page’s own read-only snapshot', async () => {
      const s = await harness.setup();
      await insertEvents(s, [{ teamId: s.f.teams.eng.id }]);
      const actor = await (async () => {
        const caller = await createServiceTokenAuth({ orm: s.db.orm }).authenticate(
          new Request('http://localhost/api/v1/me', {
            headers: { authorization: `Bearer ${s.secret}` },
          }),
        );
        if (!caller) throw new Error('no caller');
        return caller.actor;
      })();

      const written = await readEvents(s.db.orm, actor, {
        shape: async (tx, _reader, events) => {
          await tx.update(issue).set({ title: 'written from the shaper' });
          return events;
        },
      }).catch((error: unknown) => error);

      expect(
        String((written as { cause?: { message?: string } }).cause?.message ?? written),
      ).toMatch(/read-only|read only/i);
    });
  });

  it('every refusal seen above is one its operation lists', () => {
    harness.assertRecorded();
  });
});

function decodeCursorNumber(cursor: string): number {
  return Number(
    /^v1:(\d+)$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'))?.[1] ?? Number.NaN,
  );
}

/** The actor of a person the fixture did not make, as the resolver would load it for a request. */
async function actorOf2(s: Setup, memberId: string) {
  const actor = await loadClientActor(s.db.orm, s.f.workspaceId, memberId, 'web');
  if (!actor) throw new Error('no actor');
  return actor;
}
