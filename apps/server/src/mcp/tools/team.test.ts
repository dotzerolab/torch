import { handoffRecipient, member, team } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { getReport } from '../../handoffs/report.ts';
import { getTeamLoad, listTeamPeople } from '../../handoffs/team.ts';
import { actorOf, type Who } from '../../test/issue-helpers.ts';
import { asObject, type HandoffWorld, handoffWorld } from '../../test/mcp-handoff-world.ts';
import { makeServiceTokenIn } from '../../test/service-tokens.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[mcp/tools/team.test] SKIPPED: DATABASE_URL is not set. Start the dev compose and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('team tools: team_list, team_load, handoff_report', () => {
  const getDb = useSharedDatabase();
  const worlds: HandoffWorld[] = [];
  afterEach(async () => {
    for (const w of worlds.splice(0)) await w.close();
  });
  async function world() {
    const w = await handoffWorld(getDb());
    worlds.push(w);
    return w;
  }
  const idOf = (w: HandoffWorld, who: Who) => w.f.members[who].id;
  const sendOne = async (w: HandoffWorld, from: Who, to: Who[], title = 'Release notes') => {
    const answer = await w.call(from, 'handoff_send', {
      to: to.map((who) => idOf(w, who)),
      title,
      body: 'The **draft** is in the folder.',
      message: 'two minutes',
    });
    expect(answer.isError).toBe(false);
    await w.release();
    return asObject(answer).handoff as { ref: string; id: string };
  };

  describe('team_list', () => {
    it('answers what the app lists for this person: id, name, handle and activated, and no email', async () => {
      const w = await world();
      await w.db.orm
        .update(member)
        .set({ activatedAt: null })
        .where(eq(member.id, idOf(w, 'admin')));
      await w.db.orm
        .update(member)
        .set({ activatedAt: new Date() })
        .where(eq(member.id, idOf(w, 'owner')));

      for (const who of ['owner', 'member', 'guest'] as const) {
        const answer = await w.call(who, 'team_list');
        const app = await listTeamPeople(w.db.orm, await actorOf(w.db, w.f, who));
        expect(answer.isError, who).toBe(false);
        expect(asObject(answer), who).toEqual({ people: app.ok ? app.value.people : null });
      }
      const people = asObject(await w.call('member', 'team_list')).people as {
        id: string;
        handle: string;
        activated: boolean;
      }[];
      expect(people.find((p) => p.id === idOf(w, 'admin'))).toMatchObject({
        handle: 'admin',
        activated: false,
      });
      expect(people.find((p) => p.id === idOf(w, 'owner'))?.activated).toBe(true);
      for (const person of people)
        expect(Object.keys(person).sort()).toEqual(['activated', 'handle', 'id', 'name']);
      expect(JSON.stringify(people)).not.toContain('@example.test');
    });

    it('never lists a service account or a person who left, and a guest sees only the people they can see', async () => {
      const w = await world();
      const [engTeam] = await w.db.orm
        .select()
        .from(team)
        .where(eq(team.workspaceId, w.f.workspaceId));
      await makeServiceTokenIn(
        w.db,
        w.f.workspaceId,
        idOf(w, 'owner'),
        engTeam ? [engTeam.id] : [],
        { name: 'Build bot' },
      );
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, idOf(w, 'outsider')));

      const members = asObject(await w.call('member', 'team_list')).people as { handle: string }[];
      expect(members.map((p) => p.handle).join(' ')).not.toMatch(/build|bot/i);
      expect(members.map((p) => p.handle)).not.toContain('outsider');
    });

    it('a guest sees only the people they can see: not a person who shares no team with them', async () => {
      const w = await world();
      const handles = async (who: Who) =>
        (asObject(await w.call(who, 'team_list')).people as { handle: string }[]).map(
          (p) => p.handle,
        );
      expect(await handles('member')).toContain('outsider');
      const guest = await handles('guest');
      expect(guest).not.toContain('outsider');
      expect(guest).toContain('guest');
    });

    it('needs only the read scope', async () => {
      const w = await world();
      const client = await w.clientOf('member', ['read']);
      const result = await client.callTool({ name: 'team_list', arguments: {} });
      expect(result.isError).not.toBe(true);
    });
  });

  describe('team_load', () => {
    it('shows the open handoffs of each person as the app does, titles only', async () => {
      const w = await world();
      const sent = await sendOne(w, 'owner', ['member'], 'Quarterly plan');
      const done = await sendOne(w, 'owner', ['admin'], 'Finished already');
      await w.call('admin', 'handoff_set_status', { handoff: done.ref, status: 'done' });

      const answer = await w.call('member', 'team_load');

      const app = await getTeamLoad(w.db.orm, await actorOf(w.db, w.f, 'member'));
      expect(answer.isError).toBe(false);
      const people = asObject(answer).people as {
        id: string;
        open: { ref: string; title: string; status: string }[];
      }[];
      expect(people.map((p) => p.id)).toEqual(app.ok ? app.value.people.map((p) => p.id) : []);
      expect(people.find((p) => p.id === idOf(w, 'member'))?.open).toMatchObject([
        { ref: sent.ref, title: 'Quarterly plan', status: 'new' },
      ]);
      expect(people.find((p) => p.id === idOf(w, 'admin'))?.open).toEqual([]);
      const text = JSON.stringify(answer.data);
      for (const hidden of ['The **draft**', 'two minutes']) expect(text).not.toContain(hidden);
    });

    it('team_load with a guest token is forbidden as in the app', async () => {
      const w = await world();
      const answer = await w.call('guest', 'team_load');
      expect(answer).toMatchObject({ isError: true, data: { error: 'forbidden' } });
      const app = await getTeamLoad(w.db.orm, await actorOf(w.db, w.f, 'guest'));
      expect(app.ok).toBe(false);
    });
  });

  describe('handoff_report', () => {
    it('is the report of the app for the same period: the same numbers, titles only', async () => {
      const w = await world();
      const first = await sendOne(w, 'owner', ['member', 'admin'], 'Release notes');
      await w.call('member', 'handoff_set_status', { handoff: first.ref, status: 'done' });
      await sendOne(w, 'member', ['owner'], 'Budget');
      await w.call('owner', 'handoff_nudge', { handoff: first.ref });

      w.advance(1);
      const answer = await w.call('admin', 'handoff_report', { period: 'days', days: 7 });

      expect(answer.isError).toBe(false);
      const app = await getReport(
        w.db.orm,
        await actorOf(w.db, w.f, 'admin'),
        { period: 'days', days: 7 },
        { now: w.t.now() },
      );
      if (!app.ok) throw new Error('the app refused');
      const data = asObject(answer);
      expect(data.period).toEqual(app.value.period);
      expect(data.totals).toEqual(app.value.totals);
      expect(data.perPerson).toEqual(app.value.perPerson);
      expect(data.perProject).toEqual(app.value.perProject);
      expect(data.totals).toMatchObject({ sent: 2, done: 1, open: 2 });
      expect(data.sent.map((row: { title: string }) => row.title).sort()).toEqual([
        'Budget',
        'Release notes',
      ]);
      for (const row of [...data.sent, ...data.closed]) expect(row.ref).toBe(`H-${row.number}`);
      const text = JSON.stringify(answer.data);
      for (const hidden of ['The **draft**', 'two minutes']) expect(text).not.toContain(hidden);
    });

    it('the default period is last week, as in the app', async () => {
      const w = await world();
      const answer = await w.call('owner', 'handoff_report');
      const app = await getReport(
        w.db.orm,
        await actorOf(w.db, w.f, 'owner'),
        { period: 'last_week' },
        { now: w.t.now() },
      );
      expect(answer.isError).toBe(false);
      expect(asObject(answer).period).toEqual(app.ok ? app.value.period : null);
    });

    it('a report is for dates too: from and until', async () => {
      const w = await world();
      await sendOne(w, 'owner', ['member']);
      const day = w.t.clock.current.toISOString().slice(0, 10);
      const answer = await w.call('owner', 'handoff_report', { from: day, until: day });
      expect(answer.isError).toBe(false);
      expect(asObject(answer).totals.sent).toBe(1);
    });

    it('report with from after until is invalid_input', async () => {
      const w = await world();
      expect(
        await w.call('owner', 'handoff_report', { from: '2026-12-10', until: '2026-12-01' }),
      ).toMatchObject({ isError: true, data: { error: 'invalid_input' } });
    });

    it('a range of more than 366 days, a day that does not exist and a mixed request are invalid_input', async () => {
      const w = await world();
      for (const args of [
        { from: '2024-01-01', until: '2026-01-01' },
        { from: '2026-02-30', until: '2026-03-01' },
        { from: '2026-12-01' },
        { until: '2026-12-01' },
        { period: 'this_week', from: '2026-12-01', until: '2026-12-02' },
        { period: 'days' },
        { period: 'last_week', days: 5 },
        { days: 5 },
      ]) {
        expect(await w.call('owner', 'handoff_report', args), JSON.stringify(args)).toMatchObject({
          isError: true,
          data: { error: 'invalid_input' },
        });
      }
    });

    it('with a guest token it is forbidden as in the app', async () => {
      const w = await world();
      expect(await w.call('guest', 'handoff_report')).toMatchObject({
        isError: true,
        data: { error: 'forbidden' },
      });
    });

    it('a non-party member sees the numbers and titles the app shows, and nothing of the text or the files', async () => {
      const w = await world();
      const secret = await sendOne(w, 'owner', ['admin'], 'Visible title');
      const row = await w.db.orm
        .select()
        .from(handoffRecipient)
        .where(eq(handoffRecipient.handoffId, secret.id));
      expect(row).toHaveLength(1);

      const report = asObject(await w.call('member', 'handoff_report', { period: 'this_week' }));
      const load = asObject(await w.call('member', 'team_load'));
      // The same facts the app gives any member...
      expect(JSON.stringify(report)).toContain('Visible title');
      expect(JSON.stringify(load)).toContain('Visible title');
      // ...and the handoff itself stays closed to them.
      expect(await w.call('member', 'handoff_get', { handoff: secret.ref })).toMatchObject({
        isError: true,
        data: { error: 'not_found' },
      });
      for (const text of [JSON.stringify(report), JSON.stringify(load)]) {
        expect(text).not.toContain('The **draft**');
        expect(text).not.toContain('two minutes');
      }
    });
  });
});
