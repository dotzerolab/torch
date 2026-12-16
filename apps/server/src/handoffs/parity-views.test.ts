// The read views over people and handoffs as one list, one test per line, at service level. The titles are the names of
// the operations other surfaces (a tool server, the web app) must offer too, so a later coverage test can find them here.
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { getReport } from './report.ts';
import { getTeamLoad, listTeamPeople } from './team.ts';
import { at, got, releaseRow, send, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) console.warn('[handoffs/parity-views.test] SKIPPED: DATABASE_URL is not set.');

describe.skipIf(!databaseUrl)('handoff views', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f, who: (name: Who) => actorOf(db, f, name) };
  }

  it('team_list: handle, name, activation', async () => {
    const w = await world();
    const { people } = got(await listTeamPeople(w.db.orm, await w.who('member'))).value;
    const owner = people.find((p) => p.id === w.f.members.owner.id);
    expect(owner).toEqual({
      id: w.f.members.owner.id,
      handle: w.f.members.owner.handle,
      name: w.f.members.owner.name,
      activated: false,
    });
  });

  it('team_load: per person open handoffs', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['admin']);
    await releaseRow(w, sent.id);
    const { people } = got(await getTeamLoad(w.db.orm, await w.who('member'))).value;
    const admin = people.find((p) => p.id === w.f.members.admin.id);
    expect(admin?.open.map((o) => o.title)).toEqual([sent.title]);
    expect(people.find((p) => p.id === w.f.members.member.id)?.open).toEqual([]);
  });

  it('handoff_report: last week, this week, N days, from/until', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['admin'], { now: T0 });
    await releaseRow(w, sent.id, at(60));
    const asOf = new Date('2026-12-02T10:00:00Z'); // T0 is Tuesday 1 December: last week is 23-30 November.
    const report = async (spec: Parameters<typeof getReport>[2]) =>
      got(await getReport(w.db.orm, await w.who('member'), spec, { now: asOf })).value;
    expect((await report({ period: 'last_week' })).totals.sent).toBe(0);
    expect((await report({ period: 'this_week' })).totals.sent).toBe(1);
    expect((await report({ period: 'days', days: 3 })).totals.sent).toBe(1);
    expect((await report({ from: '2026-12-01', until: '2026-12-01' })).totals.sent).toBe(1);
    expect((await report({ from: '2026-11-01', until: '2026-11-30' })).totals.sent).toBe(0);
  });
});
