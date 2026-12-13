import { issue } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { archiveIssue } from '../issues/archive.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { triageCounts } from './counts.ts';
import { newTriageIssue, personOf, triageTeam } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[triage/counts.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('the triage counts', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const open = await triageTeam(db, f, 'OPN');
    const hidden = await triageTeam(db, f, 'HID', { private: true, roles: ['owner'] });
    const off = await triageTeam(db, f, 'OFF', { triage: false });
    const empty = await triageTeam(db, f, 'EMP');
    const first = await newTriageIssue(db, f, open.team.id, 'One');
    await newTriageIssue(db, f, open.team.id, 'Two');
    await newTriageIssue(db, f, hidden.team.id, 'Hidden one', 'owner');
    await newTriageIssue(db, f, off.team.id, 'Triage is off here');
    return { db, f, open, hidden, off, empty, first };
  }

  it('lists the teams with triage on that the caller sees, with the issues waiting in each', async () => {
    const { db, f, open, empty } = await setup();

    const { counts } = await triageCounts(db.orm, await personOf(db, f, 'member'));

    expect(counts).toEqual(
      expect.arrayContaining([
        { teamId: open.team.id, count: 2 },
        { teamId: empty.team.id, count: 0 },
      ]),
    );
    expect(counts).toHaveLength(2);
  });

  it('counts only visible teams: a private team the caller is not in is absent for everybody but its members', async () => {
    const { db, f, hidden, off } = await setup();

    for (const who of ['admin', 'member'] as const) {
      const { counts } = await triageCounts(db.orm, await personOf(db, f, who));
      expect(counts.map((entry) => entry.teamId)).not.toContain(hidden.team.id);
      expect(counts.map((entry) => entry.teamId)).not.toContain(off.team.id);
    }
    const { counts } = await triageCounts(db.orm, await personOf(db, f, 'owner'));
    expect(counts).toContainEqual({ teamId: hidden.team.id, count: 1 });
    expect(counts.map((entry) => entry.teamId)).not.toContain(off.team.id);
  });

  it('a guest gets an empty list, not a refusal', async () => {
    const { db, f } = await setup();

    expect(await triageCounts(db.orm, await personOf(db, f, 'guest'))).toEqual({ counts: [] });
  });

  it('an archived issue and an issue that left triage are not counted', async () => {
    const { db, f, open, first } = await setup();
    const member = await personOf(db, f, 'member');
    const extra = await newTriageIssue(db, f, open.team.id, 'Three');
    const before = (await triageCounts(db.orm, member)).counts.find(
      (entry) => entry.teamId === open.team.id,
    );
    expect(before?.count).toBe(3);

    await archiveIssue(db.orm, member, extra);
    await db.orm
      .update(issue)
      .set({ stateId: open.stateId('backlog') })
      .where(eq(issue.id, first));

    const after = (await triageCounts(db.orm, member)).counts.find(
      (entry) => entry.teamId === open.team.id,
    );
    expect(after?.count).toBe(1);
  });

  it('counts the queue of one workspace only', async () => {
    const { db, f } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const there = await triageTeam(db, other, 'THR');
    await newTriageIssue(db, other, there.team.id);

    const { counts } = await triageCounts(db.orm, await personOf(db, f, 'owner'));

    expect(counts.map((entry) => entry.teamId)).not.toContain(there.team.id);
  });
});
