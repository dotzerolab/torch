import {
  initiative,
  initiativeProject,
  issue,
  issueLabel,
  label,
  member,
  project,
  projectMilestone,
  projectTeam,
  team,
  teamMember,
  workflowState,
  workspace,
} from '@torch/shared/db/schema';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Orm } from '../db.ts';
import { withTempDatabase } from '../test/fixtures.ts';
import { PERF_INITIATIVES, PERF_ISSUES, PERF_PROJECTS, seedPerf } from './seed-perf.ts';

const databaseUrl = process.env.DATABASE_URL;

afterEach(() => vi.unstubAllEnvs());

// The guard runs before the database is touched: a handle that throws on any use proves it.
const untouchable = new Proxy({} as Orm, {
  get() {
    throw new Error('the database must not be touched');
  },
});

describe('seedPerf guard', () => {
  it('refuses when APP_URL is not this machine, and in production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('APP_URL', 'https://app.example.com');
    await expect(seedPerf(untouchable)).rejects.toThrow(/not at this machine/);

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await expect(seedPerf(untouchable, { allowRemote: true })).rejects.toThrow(/production/);
  });

  it('rejects a size that is not a positive integer', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await expect(seedPerf(untouchable, { issues: 0 })).rejects.toThrow(/positive integer/);
  });

  it('seeds 10,000 issues by default', () => {
    expect(PERF_ISSUES).toBe(10_000);
  });
});

describe.skipIf(!databaseUrl)('seedPerf (Postgres)', () => {
  it('creates one workspace with one team, two members and numbered issues, once', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await withTempDatabase(async (db) => {
      const first = await seedPerf(db.orm, { issues: 1200 });
      const second = await seedPerf(db.orm, { issues: 1200 });

      expect(first).toEqual({ created: true, workspaceSlug: 'perf' });
      expect(second).toEqual({ created: false, workspaceSlug: 'perf' });
      const count = async (
        table:
          | typeof workspace
          | typeof member
          | typeof team
          | typeof teamMember
          | typeof workflowState
          | typeof issue,
      ) => (await db.orm.select({ n: sql<number>`count(*)::int` }).from(table))[0]?.n;
      expect(await count(workspace)).toBe(1);
      expect(await count(member)).toBe(2);
      // The performance team, and PERF2: a second team of the projects that have two, with no issues.
      expect(await count(team)).toBe(2);
      expect(await count(teamMember)).toBe(4);
      expect(await count(workflowState)).toBeGreaterThan(0);
      expect(await count(issue)).toBe(1200);
      const [row] = await db.orm.select().from(team).where(eq(team.key, 'PERF'));
      expect(row?.issueCounter).toBe(1200);
      const [perf2] = await db.orm.select().from(team).where(eq(team.key, 'PERF2'));
      expect(perf2?.issueCounter).toBe(0);
      expect(await count(workflowState)).toBeGreaterThan(0);
      const numbers = await db.orm
        .select({ min: sql<number>`min(number)::int`, max: sql<number>`max(number)::int` })
        .from(issue);
      expect(numbers[0]).toEqual({ min: 1, max: 1200 });
    });
  });

  // What the 10k views need to be measured on: labels, labelled issues, estimates, due dates and sub-issues, all from
  // the issue number, so two runs (and two machines) measure the same data.
  const shape = async (orm: Orm) => {
    const n = async (query: Promise<{ n: number }[]>) => (await query)[0]?.n;
    const count = sql<number>`count(*)::int`;
    return {
      labels: await n(orm.select({ n: count }).from(label)),
      groups: await n(orm.select({ n: count }).from(label).where(eq(label.isGroup, true))),
      children: await n(orm.select({ n: count }).from(label).where(isNotNull(label.parentId))),
      labelled: await n(orm.select({ n: count }).from(issueLabel)),
      estimates: await n(orm.select({ n: count }).from(issue).where(isNotNull(issue.estimate))),
      due: await n(orm.select({ n: count }).from(issue).where(isNotNull(issue.dueDate))),
      subIssues: await n(orm.select({ n: count }).from(issue).where(isNotNull(issue.parentId))),
    };
  };

  it('seeds six labels (one group), labels on a third of the issues, estimates, due dates and sub-issues', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });

      expect(await shape(db.orm)).toEqual({
        labels: 6,
        groups: 1,
        children: 2,
        labelled: 400,
        estimates: 600,
        due: 240,
        subIssues: 24,
      });
      // A label is never put on an issue twice, and only labels that are not groups are put on issues.
      const onGroup = await db.orm
        .select({ n: sql<number>`count(*)::int` })
        .from(issueLabel)
        .innerJoin(label, and(eq(label.id, issueLabel.labelId), eq(label.isGroup, true)));
      expect(onGroup[0]?.n).toBe(0);
      // Sub-issue 50 hangs under issue 49 of the same team.
      const [child] = await db.orm.select().from(issue).where(eq(issue.number, 50));
      const [parent] = await db.orm.select().from(issue).where(eq(issue.number, 49));
      expect(child?.parentId).toBe(parent?.id);
    });
  });

  it('gives every seventh issue a description of about 300 characters and every five-hundredth one of 5 to 20 KB', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      const described = await db.orm
        .select({ number: issue.number, size: sql<number>`length(${issue.description})::int` })
        .from(issue)
        .where(sql`${issue.description} <> ''`);

      const longOnes = described.filter((row) => row.number % 500 === 0);
      const shortOnes = described.filter((row) => row.number % 500 !== 0);
      expect(longOnes.map((row) => row.number).sort((a, b) => a - b)).toEqual([500, 1000]);
      for (const row of longOnes) {
        expect(row.size).toBeGreaterThan(5_000);
        expect(row.size).toBeLessThan(20_000);
      }
      expect(shortOnes.every((row) => row.number % 7 === 0)).toBe(true);
      expect(shortOnes).toHaveLength(171);
      for (const row of shortOnes) {
        expect(row.size).toBeGreaterThan(250);
        expect(row.size).toBeLessThan(400);
      }

      // The same text the second time: nothing is written over a description that is there.
      const [before] = await db.orm.select().from(issue).where(eq(issue.number, 7));
      await seedPerf(db.orm, { issues: 1200 });
      const [after] = await db.orm.select().from(issue).where(eq(issue.number, 7));
      expect(after?.description).toBe(before?.description);
      expect(after?.description).toMatch(/^Notes on PERF issue 7: /);
      expect(after?.updatedAt).toEqual(before?.updatedAt);
    });
  });

  it('adds what is missing to a workspace that was seeded without it, and changes nothing the second time', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      const complete = await shape(db.orm);
      expect(complete.labelled).toBe(400);

      // The workspace as an earlier version of the seed left it: issues only.
      await db.orm.delete(issueLabel);
      await db.orm.delete(label).where(isNotNull(label.parentId));
      await db.orm.delete(label);
      await db.orm.update(issue).set({ estimate: null, dueDate: null, parentId: null });
      expect((await shape(db.orm)).labelled).toBe(0);

      const again = await seedPerf(db.orm, { issues: 1200 });
      expect(again).toEqual({ created: false, workspaceSlug: 'perf' });
      expect(await shape(db.orm)).toEqual(complete);

      await seedPerf(db.orm, { issues: 1200 });
      expect(await shape(db.orm)).toEqual(complete);
    });
  });

  // The roadmap is measured on 500 projects: statuses, leads and dates come from the project number, so two runs (and two
  // machines) see the same data.
  const projectShape = async (orm: Orm) => {
    const n = async (query: Promise<{ n: number }[]>) => (await query)[0]?.n;
    const count = sql<number>`count(*)::int`;
    return {
      projects: await n(orm.select({ n: count }).from(project)),
      unscheduled: await n(
        orm.select({ n: count }).from(project).where(sql`${project.startDate} is null`),
      ),
      milestones: await n(orm.select({ n: count }).from(projectMilestone)),
      projectTeams: await n(orm.select({ n: count }).from(projectTeam)),
      initiatives: await n(orm.select({ n: count }).from(initiative)),
      initiativeLinks: await n(orm.select({ n: count }).from(initiativeProject)),
      inProjects: await n(orm.select({ n: count }).from(issue).where(isNotNull(issue.projectId))),
    };
  };
  const fingerprint = async (orm: Orm) =>
    orm
      .select({
        name: project.name,
        status: project.status,
        startDate: project.startDate,
        targetDate: project.targetDate,
        health: project.health,
      })
      .from(project)
      .orderBy(project.name);

  it('running the seed twice leaves 500 projects', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    expect(PERF_PROJECTS).toBe(500);
    expect(PERF_INITIATIVES).toBe(8);
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      const first = await projectShape(db.orm);
      expect(first).toEqual({
        projects: 500,
        // About a tenth have no dates.
        unscheduled: 50,
        // Three milestones on every second project.
        milestones: 750,
        // Every project is in PERF; every fifth is also in PERF2.
        projectTeams: 600,
        initiatives: 8,
        initiativeLinks: expect.any(Number),
        // Every 25th issue is in a project, so the progress aggregate has work.
        inProjects: 48,
      });
      expect(first.initiativeLinks).toBeGreaterThanOrEqual(500);
      const [stamp] = await db.orm.select({ at: project.updatedAt }).from(project).limit(1);

      await seedPerf(db.orm, { issues: 1200 });
      expect(await projectShape(db.orm)).toEqual(first);
      const [again] = await db.orm.select({ at: project.updatedAt }).from(project).limit(1);
      expect(again?.at).toEqual(stamp?.at);
    });
  });

  it('repairs a workspace that lost some of its projects, and only those', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      const complete = await projectShape(db.orm);
      await db.orm.delete(projectMilestone);
      await db.orm.delete(initiativeProject);
      await db.orm.update(issue).set({ projectId: null, projectMilestoneId: null });
      await db.orm
        .delete(projectTeam)
        .where(
          sql`${projectTeam.projectId} in (select id from project where name like 'Perf project 00%')`,
        );
      await db.orm.delete(project).where(sql`${project.name} like 'Perf project 00%'`);
      expect((await projectShape(db.orm)).projects).toBeLessThan(500);
      await seedPerf(db.orm, { issues: 1200 });
      expect(await projectShape(db.orm)).toEqual(complete);
    });
  });

  it('titles and dates are the same on two runs', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    let one: Awaited<ReturnType<typeof fingerprint>> = [];
    let two: Awaited<ReturnType<typeof fingerprint>> = [];
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      one = await fingerprint(db.orm);
    });
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      two = await fingerprint(db.orm);
    });
    expect(one).toHaveLength(500);
    expect(two).toEqual(one);
    expect(one[0]?.name).toBe('Perf project 001');
    // Dates spread across 2026 to 2028, and a project never ends before it starts.
    const starts = one.flatMap((row) => (row.startDate ? [row.startDate] : [])).sort();
    expect(starts[0]?.slice(0, 4)).toBe('2026');
    expect(starts.at(-1)?.slice(0, 4)).toBe('2028');
    for (const row of one) {
      if (row.startDate && row.targetDate) expect(row.targetDate >= row.startDate).toBe(true);
    }
  });

  it('the 10,000-issue numbers are unchanged by the projects', async () => {
    vi.stubEnv('APP_URL', 'http://localhost:5173');
    await withTempDatabase(async (db) => {
      await seedPerf(db.orm, { issues: 1200 });
      expect(await shape(db.orm)).toEqual({
        labels: 6,
        groups: 1,
        children: 2,
        labelled: 400,
        estimates: 600,
        due: 240,
        subIssues: 24,
      });
      const numbers = await db.orm
        .select({ min: sql<number>`min(number)::int`, max: sql<number>`max(number)::int` })
        .from(issue);
      expect(numbers[0]).toEqual({ min: 1, max: 1200 });
      // PERF2 has no issue, and an issue in a project is in a team of that project.
      const strays = await db.orm.execute(sql`
        select count(*)::int as n from issue i
         where i.project_id is not null
           and not exists (select 1 from project_team pt where pt.project_id = i.project_id and pt.team_id = i.team_id)`);
      expect(strays.rows[0]).toEqual({ n: 0 });
    });
  });
});
