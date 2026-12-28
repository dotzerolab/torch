// readEvents: the pull feed of the outbox. A cursor is a commit-order number (see numbering.test.ts), a page is one
// snapshot of the database, and a person or token sees only the events of the teams they can see.
import { teamMember } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb, type Db } from '../db.ts';
import { createIssue } from '../issues/create-issue.ts';
import {
  createWorkspaceFixture,
  patient,
  pgErrorCode,
  type WorkspaceFixture,
} from '../test/fixtures.ts';
import { actorOf, makeIssue } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { createServiceTokenAuth } from '../v1/auth.ts';
import {
  DEFAULT_EVENT_LIMIT,
  decodeEventCursor,
  type EventPage,
  encodeEventCursor,
  MAX_EVENT_LIMIT,
  readEvents,
} from './read.ts';
import { pruneEvents } from './retention.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[events/read.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`expected a page, got ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

describe('the event cursor', () => {
  it('encodes a number as opaque text and decodes it back', () => {
    for (const seq of [0, 1, 41, 5000, Number.MAX_SAFE_INTEGER]) {
      const text = encodeEventCursor(seq);
      expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(text).not.toContain(String(seq));
      expect(decodeEventCursor(text)).toBe(seq);
    }
  });

  it('refuses text that is not a cursor', () => {
    const forged = (plain: string) => Buffer.from(plain, 'utf8').toString('base64url');
    for (const text of [
      '',
      'not a cursor!',
      forged('v2:5'),
      forged('v1:'),
      forged('v1:abc'),
      forged('v1:-1'),
      forged('v1:1.5'),
      forged('v1:5:6'),
      forged(`v1:${'9'.repeat(30)}`),
    ]) {
      expect(decodeEventCursor(text), text).toBeNull();
    }
  });
});

describe.skipIf(!databaseUrl)('readEvents (Postgres)', () => {
  const getDb = useSharedDatabase();

  type Who = 'owner' | 'admin' | 'member' | 'guest' | 'outsider';
  const read = async (
    db: Db,
    f: WorkspaceFixture,
    who: Who,
    options: Parameters<typeof readEvents>[2] = {},
  ) => readEvents(db.orm, await actorOf(db, f, who), options);

  /** One committed event row (one statement, so one commit: it is numbered when this returns). */
  async function putEvent(
    db: Db,
    f: WorkspaceFixture,
    over: {
      teamId?: string | null;
      type?: string;
      actorId?: string | null;
      client?: 'web' | 'api' | 'system';
      data?: Record<string, unknown>;
      at?: Date;
    } = {},
  ): Promise<{ id: string; seq: number; subjectId: string }> {
    const { rows } = await db.pool.query<{ id: string; subject_id: string }>(
      `insert into event (workspace_id, team_id, type, version, actor_id, client, subject_type, subject_id, data, occurred_at)
       values ($1, $2, $3, 1, $4, $5, 'issue', gen_random_uuid(), $6::jsonb, coalesce($7::timestamptz, now()))
       returning id, subject_id`,
      [
        f.workspaceId,
        over.teamId === undefined ? f.teams.eng.id : over.teamId,
        over.type ?? 'issue.created',
        over.actorId === undefined ? f.members.owner.id : over.actorId,
        over.client ?? 'web',
        JSON.stringify(over.data ?? { identifier: 'ENG-1' }),
        over.at ?? null,
      ],
    );
    const row = rows[0];
    if (!row) throw new Error('event insert returned no row');
    const stored = await db.pool.query<{ seq: string }>('select seq from event where id = $1', [
      row.id,
    ]);
    return { id: row.id, seq: Number(stored.rows[0]?.seq), subjectId: row.subject_id };
  }

  const idsOf = (page: EventPage) => page.events.map((event) => event.id);

  it('returns the envelope of an event', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const first = await putEvent(db, f, { data: { identifier: 'ENG-7', number: 7 } });

    const page = got(await read(db, f, 'owner')).value;

    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toEqual({
      id: first.id,
      cursor: encodeEventCursor(first.seq),
      type: 'issue.created',
      version: 1,
      occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      workspaceId: f.workspaceId,
      teamId: f.teams.eng.id,
      actor: { id: f.members.owner.id, kind: 'person', client: 'web', name: f.members.owner.name },
      subject: { type: 'issue', id: first.subjectId, identifier: 'ENG-7' },
      data: { identifier: 'ENG-7', number: 7 },
    });
    expect(page.nextCursor).toBe(encodeEventCursor(first.seq));
    expect(page.hasMore).toBe(false);
  });

  it('an event with no actor is a system event and has no name', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await putEvent(db, f, { actorId: null, client: 'system' });

    const [only] = got(await read(db, f, 'owner')).value.events;

    expect(only?.actor).toEqual({ id: null, kind: 'system', client: 'system', name: null });
  });

  it('an event written by a service account reads back as actor kind service, through the api client, with its name', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id], name: 'Billing sync' });
    const caller = await createServiceTokenAuth({ orm: db.orm }).authenticate(
      new Request('http://localhost/api/v1/me', {
        headers: { authorization: `Bearer ${made.secret}` },
      }),
    );
    if (!caller) throw new Error('the token did not authenticate');
    const created = await createIssue(db.orm, caller.actor, {
      teamId: f.teams.eng.id,
      title: 'From the integrator',
    });
    if (!created.ok) throw new Error(`create refused: ${created.error.code}`);
    const byPerson = await makeIssue(db, f, f.teams.eng.id, 'From a person');

    const events = got(await read(db, f, 'owner')).value.events;

    const fromAccount = events.filter((event) => event.actor.id === made.accountId);
    const fromPerson = events.filter((event) => event.actor.id === f.members.owner.id);
    expect(fromAccount.length).toBeGreaterThan(0);
    for (const event of fromAccount) {
      expect(event.actor).toEqual({
        id: made.accountId,
        kind: 'service',
        client: 'api',
        name: 'Billing sync',
      });
    }
    expect(fromAccount.map((event) => event.subject.id)).toContain(created.body.issue.id);
    expect(fromPerson.map((event) => event.subject.id)).toContain(byPerson.id);
    for (const event of fromPerson) expect(event.actor.kind).toBe('person');
  });

  it('a reader who cannot see the account gets no name for it, but the kind is still there', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    // The account is listed in OPS only; the guest is in ENG only, and the event belongs to ENG.
    const made = await makeServiceToken(db, f, { teamIds: [f.teams.ops.id], name: 'Hidden sync' });
    await putEvent(db, f, { actorId: made.accountId, client: 'api' });

    const [asGuest] = got(await read(db, f, 'guest')).value.events;
    const [asOwner] = got(await read(db, f, 'owner')).value.events;

    expect(asGuest?.actor).toEqual({
      id: made.accountId,
      kind: 'service',
      client: 'api',
      name: null,
    });
    expect(asOwner?.actor).toEqual({
      id: made.accountId,
      kind: 'service',
      client: 'api',
      name: 'Hidden sync',
    });
  });

  it('a token reads only the events of the teams it sees', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const inEng = await putEvent(db, f, { teamId: f.teams.eng.id });
    const inOps = await putEvent(db, f, { teamId: f.teams.ops.id });

    expect(idsOf(got(await read(db, f, 'owner')).value)).toEqual([inEng.id, inOps.id]);
    // The private team is invisible to a person who is not in it, even an admin.
    expect(idsOf(got(await read(db, f, 'admin')).value)).toEqual([inEng.id]);
    expect(idsOf(got(await read(db, f, 'guest')).value)).toEqual([inEng.id]);
    expect(idsOf(got(await read(db, f, 'outsider')).value)).toEqual([inEng.id]);
    // The team filter narrows further, and a team that cannot be seen is not found.
    expect(idsOf(got(await read(db, f, 'owner', { teamId: f.teams.ops.id })).value)).toEqual([
      inOps.id,
    ]);
    expect(await read(db, f, 'admin', { teamId: f.teams.ops.id })).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('a team-less event is never returned', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const teamless = await putEvent(db, f, { teamId: null });
    const inEng = await putEvent(db, f);

    const page = got(await read(db, f, 'owner')).value;

    expect(idsOf(page)).toEqual([inEng.id]);
    expect(idsOf(page)).not.toContain(teamless.id);
    // The cursor still moves over it.
    expect(decodeEventCursor(page.nextCursor)).toBe(inEng.seq);
  });

  it('a team removed from the account stops its events but the cursor still advances', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const guest = await actorOf(db, f, 'guest');
    const before = await putEvent(db, f);
    const firstPage = got(await readEvents(db.orm, guest, {})).value;
    expect(idsOf(firstPage)).toEqual([before.id]);

    // The guest leaves ENG; the actor object the call carries is stale, the database decides.
    await db.orm
      .delete(teamMember)
      .where(
        and(eq(teamMember.teamId, f.teams.eng.id), eq(teamMember.memberId, f.members.guest.id)),
      );
    const after = await putEvent(db, f);
    const second = got(await readEvents(db.orm, guest, { after: firstPage.nextCursor })).value;

    expect(second.events).toEqual([]);
    expect(second.hasMore).toBe(false);
    expect(decodeEventCursor(second.nextCursor)).toBe(after.seq);
  });

  it('types filters and the cursor still moves over rows it skipped', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const types = ['issue.created', 'issue.updated', 'issue.updated', 'issue.created'];
    const events = [];
    for (const type of types) events.push(await putEvent(db, f, { type }));
    const updates = [events[1], events[2]].map((event) => event?.id);

    const all = got(await read(db, f, 'owner', { types: ['issue.updated'] })).value;
    expect(idsOf(all)).toEqual(updates);
    // The newest event is not an update, yet the cursor is past it: nothing is read twice.
    expect(decodeEventCursor(all.nextCursor)).toBe(events[3]?.seq);
    expect(all.hasMore).toBe(false);

    const one = got(await read(db, f, 'owner', { types: ['issue.updated'], limit: 1 })).value;
    expect(idsOf(one)).toEqual([updates[0]]);
    expect(one.hasMore).toBe(true);
    const rest = got(
      await read(db, f, 'owner', { types: ['issue.updated'], limit: 1, after: one.nextCursor }),
    ).value;
    expect(idsOf(rest)).toEqual([updates[1]]);
  });

  it('walking with limit 3 returns every event once and ends with hasMore false', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    for (let i = 0; i < 10; i++) await putEvent(db, f);

    const walked: string[] = [];
    let after: string | undefined;
    let pages = 0;
    let more = true;
    while (more) {
      const page = got(await read(db, f, 'owner', { limit: 3, after })).value;
      walked.push(...idsOf(page));
      after = page.nextCursor;
      more = page.hasMore;
      pages++;
      // Writers keep committing while the walk goes on.
      if (pages <= 4) await putEvent(db, f);
      expect(pages).toBeLessThan(20);
    }

    const { rows } = await db.pool.query<{ id: string }>(
      'select id from event where workspace_id = $1 order by seq',
      [f.workspaceId],
    );
    expect(walked).toEqual(rows.map((row) => row.id));
    expect(new Set(walked).size).toBe(walked.length);
    expect(walked).toHaveLength(14);
  });

  it('a window of invisible events is crossed in one call without an empty page that claims the end', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    for (let i = 0; i < 25; i++) await putEvent(db, f, { teamId: f.teams.ops.id });
    const visible = await putEvent(db, f);

    // The admin cannot see the private team: the first window holds nothing for them, but it is not the end.
    const first = got(await read(db, f, 'admin', { window: 10 })).value;
    expect(first.events).toEqual([]);
    expect(first.hasMore).toBe(true);
    expect(decodeEventCursor(first.nextCursor)).toBe(10);

    const second = got(await read(db, f, 'admin', { window: 10, after: first.nextCursor })).value;
    expect(second.events).toEqual([]);
    expect(second.hasMore).toBe(true);
    expect(decodeEventCursor(second.nextCursor)).toBe(20);

    const third = got(await read(db, f, 'admin', { window: 10, after: second.nextCursor })).value;
    expect(idsOf(third)).toEqual([visible.id]);
    expect(third.hasMore).toBe(false);
    expect(decodeEventCursor(third.nextCursor)).toBe(26);
  });

  it('after=latest returns no events and a cursor at the head', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await putEvent(db, f);
    const second = await putEvent(db, f);

    const latest = got(await read(db, f, 'owner', { after: 'latest' })).value;
    expect(latest.events).toEqual([]);
    expect(latest.hasMore).toBe(false);
    expect(decodeEventCursor(latest.nextCursor)).toBe(second.seq);

    const next = await putEvent(db, f);
    const page = got(await read(db, f, 'owner', { after: latest.nextCursor })).value;
    expect(idsOf(page)).toEqual([next.id]);
  });

  it('a workspace without events answers an empty page at number 0', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);

    const page = got(await read(db, f, 'owner')).value;

    expect(page).toEqual({ events: [], nextCursor: encodeEventCursor(0), hasMore: false });
    expect(got(await read(db, f, 'owner', { after: 'latest' })).value.nextCursor).toBe(
      encodeEventCursor(0),
    );
  });

  it('a cursor from the future (a restored backup) moves back to the head instead of hiding events', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const only = await putEvent(db, f);

    const page = got(await read(db, f, 'owner', { after: encodeEventCursor(500) })).value;

    expect(page.events).toEqual([]);
    expect(decodeEventCursor(page.nextCursor)).toBe(only.seq);
  });

  it('an unknown or malformed cursor is 400', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await putEvent(db, f);
    for (const after of ['nope!', Buffer.from('v9:3').toString('base64url'), '']) {
      expect(await read(db, f, 'owner', { after }), after).toMatchObject({
        ok: false,
        status: 400,
        code: 'invalid_input',
      });
    }
  });

  it('limit must be a whole number from 1 to the maximum, and defaults to 100', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    for (const limit of [0, -1, 1.5, MAX_EVENT_LIMIT + 1]) {
      expect(await read(db, f, 'owner', { limit }), String(limit)).toMatchObject({
        ok: false,
        status: 400,
        code: 'invalid_input',
      });
    }
    expect(DEFAULT_EVENT_LIMIT).toBe(100);
    expect(MAX_EVENT_LIMIT).toBe(200);
    for (let i = 0; i < 3; i++) await putEvent(db, f);
    expect(got(await read(db, f, 'owner', { limit: MAX_EVENT_LIMIT })).value.events).toHaveLength(
      3,
    );
  });

  it('an actor name is null for a member the reader may not see', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    // The outsider is in no team: a guest shares none with them, the owner sees everybody.
    await putEvent(db, f, { actorId: f.members.outsider.id });
    await putEvent(db, f, { actorId: f.members.member.id });

    const guest = got(await read(db, f, 'guest')).value.events.map((event) => event.actor);
    expect(guest.map((actor) => actor.name)).toEqual([null, f.members.member.name]);
    // The id stays: it is the actor's address, not their name.
    expect(guest.map((actor) => actor.id)).toEqual([f.members.outsider.id, f.members.member.id]);

    const owner = got(await read(db, f, 'owner')).value.events.map((event) => event.actor.name);
    expect(owner).toEqual([f.members.outsider.name, f.members.member.name]);
  });

  it('externalRefs are in data', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = f.teams.eng;
    await makeIssue(db, f, t.id, 'From outside', {
      externalRef: { source: 'tracker', id: 'T-1', url: 'https://tracker.example.test/T-1' },
    });

    const [created] = got(await read(db, f, 'owner')).value.events;

    expect(created?.type).toBe('issue.created');
    expect(created?.data.externalRefs).toEqual([
      { source: 'tracker', id: 'T-1', url: 'https://tracker.example.test/T-1' },
    ]);
    expect(created?.subject.identifier).toMatch(/^ENG-\d+$/);
  });
  it('the read runs at repeatable read and read only: an insert inside it is refused by the database', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await putEvent(db, f);
    const reader = await actorOf(db, f, 'owner');
    const seen: { isolation?: string; readOnly?: string } = {};
    let probed = false;
    const spy = spyOnPool(db.pool, {
      before: async (text, run) => {
        if (probed || !/from "event"/.test(text)) return;
        probed = true;
        const { rows } = (await run(
          `select current_setting('transaction_isolation') as isolation, current_setting('transaction_read_only') as read_only`,
        )) as { rows: { isolation: string; read_only: string }[] };
        seen.isolation = rows[0]?.isolation;
        seen.readOnly = rows[0]?.read_only;
        await run(
          `insert into event (workspace_id, type, version, client, subject_type, subject_id)
           values ('${f.workspaceId}', 'issue.created', 1, 'system', 'issue', gen_random_uuid())`,
        );
      },
    });
    try {
      const failure = await readEvents(db.orm, reader, {}).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(seen).toEqual({ isolation: 'repeatable read', readOnly: 'on' });
      // 25006: cannot execute INSERT in a read-only transaction.
      expect(pgErrorCode(failure)).toBe('25006');
    } finally {
      spy.stop();
    }
  });
  it('a prune that commits between the two reads gives the page or 410, never a page with a hole', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 3; i++) await putEvent(db, f, { at: old });
    for (let i = 0; i < 2; i++) await putEvent(db, f);
    const reader = await actorOf(db, f, 'owner');
    // The prune runs on a connection of its own, right before the event rows of the page are read.
    const pruner = patient(createDb(String(db.pool.options.connectionString)));
    let pruned = 0;
    const spy = spyOnPool(db.pool, {
      before: async (text) => {
        if (pruned > 0 || !/from "event"/.test(text)) return;
        pruned = await pruneEvents(pruner.orm, new Date());
      },
    });
    try {
      // Number 1 is a valid cursor in the snapshot of the page (nothing was pruned yet).
      const page = got(await readEvents(db.orm, reader, { after: encodeEventCursor(1) })).value;
      expect(pruned).toBe(3);
      // The page is the old snapshot: numbers 2 to 5, no hole although 2 and 3 are gone by now.
      expect(page.events.map((event) => decodeEventCursor(event.cursor))).toEqual([2, 3, 4, 5]);
      expect(decodeEventCursor(page.nextCursor)).toBe(5);
    } finally {
      spy.stop();
      await pruner.close();
    }
    // A later page with the same cursor is told the truth.
    expect(await readEvents(db.orm, reader, { after: encodeEventCursor(1) })).toMatchObject({
      ok: false,
      status: 410,
      code: 'cursor_expired',
    });
  });
});
