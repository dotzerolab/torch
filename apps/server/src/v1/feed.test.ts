// What the event feed of /api/v1 does with the planning fields of an issue (cycle, project, milestone). They belong to
// the app: a token's feed carries no key of them, and an event that said nothing but them is not delivered at all, while
// the cursor still moves past it.
import { cycle, issue, project, projectMilestone, projectTeam } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { recordIssueChange, type SystemActor } from '../activity/record.ts';
import { createIssue } from '../issues/create-issue.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { actorOf, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness } from '../test/v1-harness.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[v1/feed.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const PLANNING_KEYS = ['cycleId', 'projectId', 'projectMilestoneId'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

type Setup = Awaited<ReturnType<ReturnType<typeof createV1Harness>['setup']>>;
type Wire = {
  id: string;
  type: string;
  cursor: string;
  // biome-ignore lint/suspicious/noExplicitAny: event data is JSON that the tests read field by field
  data: any;
  subject: { identifier: string | null };
};

describe.skipIf(!databaseUrl)('the v1 event feed and the planning fields', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);

  async function planningRows(s: Setup) {
    const { db, f } = s;
    const [open] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams.eng.id,
        number: 1,
        startsAt: new Date(Date.UTC(2027, 0, 4)),
        endsAt: new Date(Date.UTC(2027, 0, 4) + 14 * DAY_MS),
        timezone: 'UTC',
      })
      .returning();
    const [proj] = await db.orm
      .insert(project)
      .values({ workspaceId: f.workspaceId, name: 'Launch', createdBy: f.members.owner.id })
      .returning();
    if (!open || !proj) throw new Error('planning rows missing');
    await db.orm
      .insert(projectTeam)
      .values({ workspaceId: f.workspaceId, projectId: proj.id, teamId: f.teams.eng.id });
    const [milestone] = await db.orm
      .insert(projectMilestone)
      .values({ workspaceId: f.workspaceId, projectId: proj.id, name: 'Beta' })
      .returning();
    if (!milestone) throw new Error('milestone missing');
    return { open, proj, milestone };
  }

  /** Every page of the feed, following `nextCursor` until `hasMore` is false. */
  async function walk(s: Setup, limit: number) {
    const pages: { events: Wire[]; nextCursor: string; hasMore: boolean }[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 500; guard++) {
      const answer = await s.call('GET', '/api/v1/events', {
        query: { limit: String(limit), ...(after ? { after } : {}) },
      });
      expect(answer.status, JSON.stringify(answer.json)).toBe(200);
      pages.push(answer.json);
      after = answer.json.nextCursor;
      if (!answer.json.hasMore) return pages;
    }
    throw new Error('the feed never ended');
  }

  it('the v1 feed of a service token returns no cycleId, projectId or projectMilestoneId anywhere in data', async () => {
    const s = await harness.setup();
    const { open, proj, milestone } = await planningRows(s);
    const member = await actorOf(s.db, s.f, 'member');

    // A create that starts with a project, an update of the title together with all three, and a later project change.
    const made = await createIssue(s.db.orm, member, {
      teamId: s.f.teams.eng.id,
      title: 'Starts in a project',
      projectId: proj.id,
      projectMilestoneId: milestone.id,
      cycleId: open.id,
    });
    if (!made.ok) throw new Error(`create refused: ${made.error.code}`);
    await updateIssue(s.db.orm, member, made.body.issue.id, { title: 'Renamed', cycleId: null });

    const [page] = await walk(s, 200);
    const text = JSON.stringify(page?.events);
    for (const key of PLANNING_KEYS) expect(text, key).not.toContain(key);
    for (const value of [open.id, proj.id, milestone.id]) expect(text).not.toContain(value);
    // The create is still there, as it was.
    expect(page?.events.map((entry) => entry.type)).toEqual(['issue.created', 'issue.updated']);
  });

  it('an issue.updated that changes a planning key and the title keeps its row, with the title only', async () => {
    const s = await harness.setup();
    const { open, proj } = await planningRows(s);
    const target = await makeIssue(s.db, s.f, s.f.teams.eng.id, 'Before');
    const member = await actorOf(s.db, s.f, 'member');
    await updateIssue(s.db.orm, member, target.id, {
      title: 'After',
      cycleId: open.id,
      projectId: proj.id,
    });

    const [page] = await walk(s, 200);
    const updated = page?.events.filter((entry) => entry.type === 'issue.updated') ?? [];
    expect(updated).toHaveLength(1);
    expect(Object.keys(updated[0]?.data.changes)).toEqual(['title']);
  });

  it('a 50-issue rollover plus a project-only change add 0 rows to a token’s feed, and the walk ends at the same place', async () => {
    const s = await harness.setup();
    const { open, proj } = await planningRows(s);
    const member = await actorOf(s.db, s.f, 'member');
    const system: SystemActor = {
      workspaceId: s.f.workspaceId,
      memberId: null,
      client: 'system',
    };

    const first = await makeIssue(s.db, s.f, s.f.teams.eng.id, 'First');
    const crowd = [];
    for (let n = 0; n < 50; n++) {
      crowd.push(await makeIssue(s.db, s.f, s.f.teams.eng.id, `Crowd ${n}`));
    }
    const beforeRollover = await walk(s, 200);
    const seenBefore = beforeRollover.flatMap((page) => page.events.map((entry) => entry.id));

    // The rollover: the system moves all fifty into the next cycle, one history row and one event each.
    for (const row of crowd) {
      await s.db.orm.transaction(async (tx) => {
        const [after] = await tx
          .update(issue)
          .set({ cycleId: open.id })
          .where(eq(issue.id, row.id))
          .returning();
        if (!after) throw new Error('issue vanished');
        await recordIssueChange(tx, system, { kind: 'updated', before: row, after });
      });
    }
    // A project-only change by a person.
    await updateIssue(s.db.orm, member, first.id, { projectId: proj.id });

    // The token sees exactly what it saw, whatever the page size, and the walk ends: the cursor moved past every
    // event it was not shown.
    for (const limit of [1, 7, 200]) {
      const pages = await walk(s, limit);
      const seen = pages.flatMap((page) => page.events.map((entry) => entry.id));
      expect(seen, `limit ${limit}`).toEqual(seenBefore);
      const last = pages.at(-1);
      expect(last?.hasMore).toBe(false);
      const again = await s.call('GET', '/api/v1/events', {
        query: { after: last?.nextCursor ?? '' },
      });
      expect(again.json.events).toEqual([]);
      expect(again.json.hasMore).toBe(false);
    }

    // A real change after all of them still arrives, and it is the only new row.
    await updateIssue(s.db.orm, member, first.id, { title: 'First, renamed' });
    const [all] = await walk(s, 200);
    expect(all?.events.map((entry) => entry.id).length).toBe(seenBefore.length + 1);
    expect(all?.events.at(-1)?.data.changes).toEqual({
      title: { before: 'First', after: 'First, renamed' },
    });
  });
});
