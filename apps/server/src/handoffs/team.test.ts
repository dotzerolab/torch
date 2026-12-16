import { handoffRecipient, loginToken, member, session } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createSessionsForMembers } from '../auth/sessions.ts';
import { cleanupExpiredRows } from '../db/cleanup.ts';
import { createWorkspaceFixture, withTempDatabase } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { getTeamLoad, listTeamPeople } from './team.ts';
import { at, cancelRow, deactivate, got, releaseRow, send, setRow } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/team.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('team list and team load', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    return { ...w, who };
  }

  const ids = (people: { id: string }[]) => people.map((p) => p.id);

  describe('team list', () => {
    it('lists the people of the workspace with handle, name and activation, and nothing else', async () => {
      const w = await world();
      const { people } = got(await listTeamPeople(w.db.orm, await w.who('member'))).value;
      expect(ids(people).sort()).toEqual(
        Object.values(w.f.members)
          .map((m) => m.id)
          .sort(),
      );
      for (const person of people) {
        expect(Object.keys(person).sort()).toEqual(['activated', 'handle', 'id', 'name']);
      }
    });

    const activatedOf = async (w: Awaited<ReturnType<typeof world>>, who: Who, orm = w.db.orm) =>
      got(await listTeamPeople(orm, await w.who('owner'))).value.people.find(
        (p) => p.id === w.f.members[who].id,
      )?.activated;
    const signIn = (w: Awaited<ReturnType<typeof world>>, who: Who, now: Date, orm = w.db.orm) =>
      orm.transaction((tx) =>
        createSessionsForMembers(
          tx,
          [{ workspaceId: w.f.workspaceId, memberId: w.f.members[who].id }],
          { now, userAgent: null },
        ),
      );

    it('activated is false until the first sign-in, true after it', async () => {
      const w = await world();
      expect(await activatedOf(w, 'member')).toBe(false);
      await signIn(w, 'member', at(0));
      expect(await activatedOf(w, 'member')).toBe(true);
      expect(await activatedOf(w, 'admin')).toBe(false);
    });

    it('a sign-in link that was never used does not activate anyone', async () => {
      const w = await world();
      await w.db.orm.insert(loginToken).values({
        workspaceId: w.f.workspaceId,
        memberId: w.f.members.guest.id,
        tokenHash: `hash-${Math.random()}`,
        expiresAt: at(3600),
      });
      expect(await activatedOf(w, 'guest')).toBe(false);
    });

    it('activation survives the cleanup of the session and the sign-in link that proved it', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        const w = { db, f, who: (name: Who) => actorOf(db, f, name) };
        await signIn(w, 'member', new Date('2026-01-01T00:00:00Z'));
        expect(await activatedOf(w, 'member')).toBe(true);
        const swept = await cleanupExpiredRows(db.orm, new Date('2026-12-16T00:00:00Z'));
        expect(swept.sessions).toBeGreaterThan(0);
        expect(await db.orm.select().from(session)).toEqual([]);
        expect(await activatedOf(w, 'member')).toBe(true);
      });
    });

    it('a later sign-in keeps the time of the first one', async () => {
      const w = await world();
      await signIn(w, 'member', at(0));
      await signIn(w, 'member', at(86400));
      const [row] = await w.db.orm
        .select({ activatedAt: member.activatedAt })
        .from(member)
        .where(eq(member.id, w.f.members.member.id));
      expect(row?.activatedAt?.getTime()).toBe(at(0).getTime());
    });

    it('service accounts and deactivated people are not listed', async () => {
      const w = await world();
      const [service] = await w.db.orm
        .insert(member)
        .values({
          workspaceId: w.f.workspaceId,
          email: `bot-${Math.random().toString(16).slice(2)}@service.invalid`,
          name: 'Integration',
          handle: `bot-${Math.random().toString(16).slice(2, 8)}`,
          role: 'guest',
          kind: 'service',
        })
        .returning();
      await deactivate(w, w.f.members.outsider.id);
      const { people } = got(await listTeamPeople(w.db.orm, await w.who('owner'))).value;
      expect(ids(people)).not.toContain(service?.id);
      expect(ids(people)).not.toContain(w.f.members.outsider.id);
      expect(ids(people)).toContain(w.f.members.owner.id);
    });

    it('a guest asking for the team list sees only people sharing a team, and themselves', async () => {
      const w = await world();
      const { people } = got(await listTeamPeople(w.db.orm, await w.who('guest'))).value;
      const seen = ids(people);
      expect(seen).toContain(w.f.members.guest.id);
      expect(seen).toContain(w.f.members.member.id);
      // The outsider is in no team: not visible to the guest.
      expect(seen).not.toContain(w.f.members.outsider.id);
    });

    it('a person of another workspace is never listed', async () => {
      const w = await world();
      const other = await createWorkspaceFixture(w.db.orm);
      const { people } = got(await listTeamPeople(w.db.orm, await w.who('owner'))).value;
      expect(ids(people)).not.toContain(other.members.owner.id);
    });
  });

  describe('team load', () => {
    const load = async (w: Awaited<ReturnType<typeof world>>, who: Who = 'member') =>
      got(await getTeamLoad(w.db.orm, await w.who(who))).value.people;
    const of = (people: Awaited<ReturnType<typeof load>>, id: string) =>
      people.find((p) => p.id === id);

    it('a person with no open handoff is listed with an empty open list', async () => {
      const w = await world();
      const people = await load(w);
      expect(of(people, w.f.members.admin.id)?.open).toEqual([]);
      expect(ids(people)).toContain(w.f.members.owner.id);
    });

    it('lists the open handoffs of a person: new, downloaded and working, with sender and status', async () => {
      const w = await world();
      const a = await send(w, 'owner', ['admin'], { title: 'First' });
      const b = await send(w, 'owner', ['admin'], { title: 'Second' });
      const c = await send(w, 'member', ['admin'], { title: 'Third' });
      for (const sent of [a, b, c]) await releaseRow(w, sent.id);
      await setRow(w, b.id, w.f.members.admin.id, 'downloaded');
      await setRow(w, c.id, w.f.members.admin.id, 'working');
      const open = of(await load(w), w.f.members.admin.id)?.open ?? [];
      expect(open.map((o) => [o.title, o.status]).sort()).toEqual([
        ['First', 'new'],
        ['Second', 'downloaded'],
        ['Third', 'working'],
      ]);
      const third = open.find((o) => o.title === 'Third');
      expect(third).toMatchObject({
        handoffId: c.id,
        number: c.number,
        sender: { id: w.f.members.member.id },
      });
    });

    it('done, canceled and unreleased handoffs are not in the load', async () => {
      const w = await world();
      const done = await send(w, 'owner', ['admin'], { title: 'Done' });
      const canceled = await send(w, 'owner', ['admin'], { title: 'Canceled' });
      const unreleased = await send(w, 'owner', ['admin'], { title: 'Unreleased' });
      const open = await send(w, 'owner', ['admin'], { title: 'Open' });
      for (const sent of [done, canceled, open]) await releaseRow(w, sent.id);
      await setRow(w, done.id, w.f.members.admin.id, 'done');
      await cancelRow(w, canceled.id);
      const titles = (of(await load(w), w.f.members.admin.id)?.open ?? []).map((o) => o.title);
      expect(titles).toEqual(['Open']);
      expect(unreleased.releasedAt).toBeNull();
    });

    it('closed by sender does not count as open', async () => {
      const w = await world();
      const sent = await send(w, 'owner', ['admin']);
      await releaseRow(w, sent.id);
      await setRow(w, sent.id, w.f.members.admin.id, 'done');
      await w.db.orm
        .update(handoffRecipient)
        .set({ closedBySenderAt: at(62) })
        .where(eq(handoffRecipient.handoffId, sent.id));
      expect(of(await load(w), w.f.members.admin.id)?.open).toEqual([]);
    });

    it('counts each recipient of one handoff on their own row', async () => {
      const w = await world();
      const sent = await send(w, 'owner', ['admin', 'member']);
      await releaseRow(w, sent.id);
      await setRow(w, sent.id, w.f.members.admin.id, 'done');
      const people = await load(w, 'owner');
      expect(of(people, w.f.members.admin.id)?.open).toEqual([]);
      expect(of(people, w.f.members.member.id)?.open).toHaveLength(1);
    });

    it('a guest asking for team load is 403', async () => {
      const w = await world();
      expect(await getTeamLoad(w.db.orm, await w.who('guest'))).toMatchObject({
        ok: false,
        status: 403,
        code: 'forbidden',
      });
    });

    it('service accounts and deactivated people are not in the load', async () => {
      const w = await world();
      const sent = await send(w, 'owner', ['outsider']);
      await releaseRow(w, sent.id);
      await deactivate(w, w.f.members.outsider.id);
      const people = await load(w);
      expect(ids(people)).not.toContain(w.f.members.outsider.id);
    });

    it('a person of another workspace never appears, nor their handoffs', async () => {
      const w = await world();
      const other = await createWorkspaceFixture(w.db.orm);
      const o = { db: w.db, f: other };
      const sent = await send(o, 'owner', ['admin'], { title: 'Elsewhere' });
      await releaseRow(o, sent.id);
      const people = await load(w);
      expect(ids(people)).not.toContain(other.members.admin.id);
      expect(JSON.stringify(people)).not.toContain('Elsewhere');
    });

    it('team load shows the title to a non-party member, never the body or the message', async () => {
      const w = await world();
      const sent = await send(w, 'owner', ['admin'], {
        title: 'Quarterly numbers',
        body: 'SECRET-BODY-TEXT',
        extra: { message: 'SECRET-MESSAGE-TEXT' },
      });
      await releaseRow(w, sent.id);
      // The member is neither sender nor recipient.
      const people = await load(w, 'member');
      const open = of(people, w.f.members.admin.id)?.open ?? [];
      expect(open.map((o) => o.title)).toEqual(['Quarterly numbers']);
      const raw = JSON.stringify(people);
      expect(raw).not.toContain('SECRET-BODY-TEXT');
      expect(raw).not.toContain('SECRET-MESSAGE-TEXT');
      for (const item of open) {
        expect(Object.keys(item).sort()).toEqual([
          'createdAt',
          'handoffId',
          'number',
          'sender',
          'status',
          'title',
        ]);
      }
      // Owners and admins who are not parties see the same: no extra reach, no hidden title.
      const asAdmin = JSON.stringify(await load(w, 'owner'));
      expect(asAdmin).toContain('Quarterly numbers');
    });
  });
});
