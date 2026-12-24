import { randomUUID } from 'node:crypto';
import { encodeCursor } from '@torch/mcp';
import {
  cycle,
  issue,
  issueLabel,
  project,
  projectMilestone,
  projectTeam,
  teamMember,
  workflowState,
} from '@torch/shared/db/schema';
import { type ViewFilter, viewFilterSchema } from '@torch/shared/views';
import { compileFilter, type MatchRow } from '@torch/shared/views-match';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, newLabel } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { FILTER_SQL, type ScanInput, scanIssues } from './scan.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[issues/scan.test] SKIPPED the scan tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const TODAY = '2026-11-26';

/** A small deterministic generator, so a failure is the same failure next time. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T;
  const some = <T>(list: readonly T[], most: number): T[] => {
    const count = 1 + int(most);
    return Array.from({ length: count }, () => pick(list));
  };
  return { next, int, pick, some, chance: (p: number) => next() < p };
}

const TITLES = [
  'alpha task',
  'Beta report',
  'Login page broken',
  'Billing export',
  '100% done',
  'snake_case name',
  'plain',
  'Gamma ray',
];

describe.skipIf(!databaseUrl)('scanning issues', () => {
  const getDb = useSharedDatabase();

  async function page(
    f: WorkspaceFixture,
    who: 'owner' | 'admin' | 'member' | 'guest' | 'outsider',
    input: Partial<ScanInput> = {},
  ) {
    const db = getDb();
    return scanIssues(db.orm, await actorOf(db, f, who, 'mcp'), {
      filter: {},
      today: TODAY,
      limit: 100,
      ...input,
    });
  }
  const idsOf = (result: Awaited<ReturnType<typeof page>>) => {
    if (!result.ok) throw new Error(`scan refused: ${result.code}`);
    return result.value.items.map((row) => row.id);
  };

  it('has a SQL clause for every key of a view filter', () => {
    expect(Object.keys(FILTER_SQL).sort()).toEqual(Object.keys(viewFilterSchema.shape).sort());
  });

  it('SQL and matchesFilter agree', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const docs = await freshTeam(db, f, 'DOC');
    const teams = [
      { team: f.teams.eng, states: f.states.eng },
      { team: f.teams.ops, states: f.states.ops },
      { team: docs.team, states: null },
    ];
    const states = await db.orm
      .select()
      .from(workflowState)
      .where(eq(workflowState.workspaceId, f.workspaceId));
    const typeOf = new Map(states.map((state) => [state.id, state.type]));
    const statesOf = (teamId: string) => states.filter((state) => state.teamId === teamId);
    const labels = [
      await newLabel(db, f, 'scan-one'),
      await newLabel(db, f, 'scan-two'),
      await newLabel(db, f, 'scan-three'),
    ];
    const g = generator(20261224);

    const projects = [] as { id: string; milestones: string[] }[];
    for (const name of ['Scan project A', 'Scan project B']) {
      const [made] = await db.orm
        .insert(project)
        .values({ workspaceId: f.workspaceId, name, createdBy: f.members.owner.id })
        .returning();
      if (!made) throw new Error('project');
      await db.orm.insert(projectTeam).values(
        teams.map(({ team }) => ({
          workspaceId: f.workspaceId,
          projectId: made.id,
          teamId: team.id,
        })),
      );
      const milestones = await db.orm
        .insert(projectMilestone)
        .values(
          [1, 2].map((n) => ({ workspaceId: f.workspaceId, projectId: made.id, name: `M${n}` })),
        )
        .returning();
      projects.push({ id: made.id, milestones: milestones.map((m) => m.id) });
    }
    const cyclesOf = new Map<string, string[]>();
    for (const { team } of teams) {
      const made = await db.orm
        .insert(cycle)
        .values(
          [1, 2].map((number) => ({
            workspaceId: f.workspaceId,
            teamId: team.id,
            number,
            startsAt: new Date(Date.now() + number * 14 * 86_400_000),
            endsAt: new Date(Date.now() + (number * 14 + 13) * 86_400_000),
            timezone: 'UTC',
          })),
        )
        .returning();
      cyclesOf.set(
        team.id,
        made.map((c) => c.id),
      );
    }

    const people = [f.members.owner.id, f.members.admin.id, f.members.member.id];
    const dues = [null, '2026-11-20', '2026-11-26', '2026-11-29', '2026-12-05', '2027-01-30'];
    type Made = {
      row: typeof issue.$inferInsert & { id: string };
      labelIds: string[];
      key: string;
    };
    const made: Made[] = [];
    for (let i = 0; i < 300; i++) {
      const { team } = teams[i % 3] as (typeof teams)[number];
      const own = statesOf(team.id);
      const chosenProject = g.chance(0.5) ? g.pick(projects) : null;
      const row = {
        id: randomUUID(),
        workspaceId: f.workspaceId,
        teamId: team.id,
        number: 1000 + Math.floor(i / 3),
        title: `${g.pick(TITLES)} ${i}`,
        stateId: g.pick(own).id,
        priority: g.int(5),
        assigneeId: g.chance(0.3) ? null : g.pick(people),
        creatorId: g.pick(people),
        dueDate: g.pick(dues),
        cycleId: g.chance(0.5) ? g.pick(cyclesOf.get(team.id) ?? []) : null,
        projectId: chosenProject?.id ?? null,
        projectMilestoneId:
          chosenProject && g.chance(0.5) ? g.pick(chosenProject.milestones) : null,
        updatedAt: new Date(Date.now() - g.int(10_000_000) * 1000),
        archivedAt: g.chance(0.06) ? new Date() : null,
      };
      const own_labels = [...new Set(g.chance(0.4) ? g.some(labels, 2).map((l) => l.id) : [])];
      made.push({ row, labelIds: own_labels, key: team.key });
    }
    await db.orm.insert(issue).values(made.map((entry) => entry.row));
    await db.orm.insert(issueLabel).values(
      made.flatMap((entry) =>
        entry.labelIds.map((labelId) => ({
          workspaceId: f.workspaceId,
          teamId: entry.row.teamId,
          issueId: entry.row.id,
          labelId,
        })),
      ),
    );

    // Everything the workspace holds, the fixture's own issues too: what the matcher is given is read back, not remembered.
    const keyOf = new Map(teams.map(({ team }) => [team.id, team.key]));
    const stored = await db.orm.select().from(issue).where(eq(issue.workspaceId, f.workspaceId));
    const links = await db.orm
      .select()
      .from(issueLabel)
      .where(eq(issueLabel.workspaceId, f.workspaceId));
    const labelsOf = new Map<string, string[]>();
    for (const link of links)
      labelsOf.set(link.issueId, [...(labelsOf.get(link.issueId) ?? []), link.labelId]);
    const toRow = (row: (typeof stored)[number]): MatchRow => ({
      identifier: `${keyOf.get(row.teamId)}-${row.number}`,
      labelIds: labelsOf.get(row.id) ?? [],
      issue: {
        title: row.title,
        state_id: row.stateId,
        priority: row.priority,
        assignee_id: row.assigneeId,
        creator_id: row.creatorId,
        due_date: row.dueDate,
        cycle_id: row.cycleId,
        project_id: row.projectId,
        project_milestone_id: row.projectMilestoneId,
      },
    });
    const live = stored.filter((row) => !row.archivedAt);
    const meId = f.members.owner.id;
    const ctx = { meId, today: TODAY, stateTypeOf: (id: string) => typeOf.get(id) };
    const everyState = states.map((state) => state.id);
    const everyProject = projects.map((p) => p.id);
    const everyMilestone = projects.flatMap((p) => p.milestones);
    const everyCycle = [...cyclesOf.values()].flat();
    const gone = () => randomUUID();

    const filters: ViewFilter[] = [{}];
    for (let n = 0; n < 200; n++) {
      const filter: ViewFilter = {};
      if (g.chance(0.3))
        filter.state = [...g.some(everyState, 3), ...(g.chance(0.2) ? [gone()] : [])];
      if (g.chance(0.3))
        filter.stateType = g.some(
          ['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const,
          2,
        );
      if (g.chance(0.4))
        filter.assignee = g.some(
          ['me', 'none', f.members.admin.id, f.members.member.id, gone()],
          3,
        );
      if (g.chance(0.3))
        filter.creator = g.some(['me', f.members.admin.id, f.members.member.id, gone()], 2);
      if (g.chance(0.3)) filter.priority = g.some([0, 1, 2, 3, 4], 3);
      if (g.chance(0.3))
        filter.label = [
          ...g.some(
            labels.map((l) => l.id),
            2,
          ),
          ...(g.chance(0.2) ? [gone()] : []),
        ];
      if (g.chance(0.3)) filter.due = g.some(['overdue', 'week', 'none'] as const, 3);
      if (g.chance(0.25)) filter.cycle = g.some(['none', ...everyCycle, gone()], 3);
      if (g.chance(0.25)) filter.project = g.some(['none', ...everyProject, gone()], 2);
      if (g.chance(0.25)) filter.milestone = g.some(['none', ...everyMilestone, gone()], 2);
      if (g.chance(0.3))
        filter.text = g.pick([
          'alpha',
          'LOGIN',
          'doc-1',
          'eng-2',
          '%',
          '_',
          '100%',
          'snake_',
          '  beta  ',
          'nomatch',
          '1',
          ' ',
        ]);
      // Empty lists are no filter at all, in both: a few of them keep that honest.
      if (g.chance(0.05)) filter.label = [];
      if (g.chance(0.05)) filter.text = '   ';
      filters.push(viewFilterSchema.parse(filter));
    }

    let nonEmpty = 0;
    for (const filter of filters) {
      const test = compileFilter(filter, ctx);
      const expected = live.filter((row) => test(toRow(row))).map((row) => row.id);
      const result = await page(f, 'owner', { filter, limit: 500 });
      const got = idsOf(result);
      expect(new Set(got).size, JSON.stringify(filter)).toBe(got.length);
      expect([...got].sort(), JSON.stringify(filter)).toEqual([...expected].sort());
      if (expected.length > 0) nonEmpty++;
    }
    // The comparison is not empty by luck: most filters keep some rows and most drop some.
    expect(nonEmpty).toBeGreaterThan(80);
    expect(
      idsOf(await page(f, 'owner', { filter: {}, limit: 500, includeArchived: true })).length,
    ).toBe(stored.length);
    expect(stored.length).toBeGreaterThan(300);
    // Newest first, then by id: the order the cursor follows.
    const all = idsOf(await page(f, 'owner', { filter: {}, limit: 500 }));
    const stamped = await db.orm
      .select({ id: issue.id, at: issue.updatedAt })
      .from(issue)
      .where(eq(issue.workspaceId, f.workspaceId));
    const rank = new Map(stamped.map((row) => [row.id, row.at.getTime()]));
    for (let i = 1; i < all.length; i++) {
      const before = rank.get(all[i - 1] as string) as number;
      const after = rank.get(all[i] as string) as number;
      expect(before).toBeGreaterThanOrEqual(after);
    }
  }, 60_000);

  it("a filter naming a private team's label or cycle returns nothing from that team for a non-member", async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const secretLabel = await newLabel(db, f, 'scan-secret', { teamId: f.teams.ops.id });
    const secret = await makeIssue(db, f, f.teams.ops.id, 'Scan secret', {}, 'member');
    const open = await makeIssue(db, f, f.teams.eng.id, 'Scan open');
    const [secretCycle] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams.ops.id,
        number: 1,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 86_400_000),
        timezone: 'UTC',
      })
      .returning();
    if (!secretCycle) throw new Error('cycle');
    await db.orm.insert(issueLabel).values({
      workspaceId: f.workspaceId,
      teamId: f.teams.ops.id,
      issueId: secret.id,
      labelId: secretLabel.id,
    });
    await db.orm.update(issue).set({ cycleId: secretCycle.id }).where(eq(issue.id, secret.id));

    for (const filter of [{ label: [secretLabel.id] }, { cycle: [secretCycle.id] }, {}]) {
      expect(idsOf(await page(f, 'member', { filter })), JSON.stringify(filter)).toContain(
        secret.id,
      );
      const seen = idsOf(await page(f, 'admin', { filter }));
      expect(seen, JSON.stringify(filter)).not.toContain(secret.id);
    }
    expect(idsOf(await page(f, 'admin', { filter: {} }))).toContain(open.id);
    // The team itself, by id: the same refusal as for a team that is not there.
    const refused = await page(f, 'admin', { teamId: f.teams.ops.id });
    expect(refused).toMatchObject({ ok: false, code: 'not_found' });
    const missing = await page(f, 'admin', { teamId: randomUUID() });
    expect(missing).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('a guest scans only their teams', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const pub = await freshTeam(db, f, 'PUB');
    await db.orm
      .delete(teamMember)
      .where(and(eq(teamMember.teamId, pub.team.id), eq(teamMember.memberId, f.members.guest.id)));
    const inPublic = await makeIssue(
      db,
      f,
      pub.team.id,
      'Scan in a public team the guest is not in',
    );
    const inEng = await makeIssue(db, f, f.teams.eng.id, 'Scan in the guest team');
    const inOps = await makeIssue(db, f, f.teams.ops.id, 'Scan in a private team', {}, 'member');
    const guest = idsOf(await page(f, 'guest'));
    expect(guest).toContain(inEng.id);
    expect(guest).not.toContain(inPublic.id);
    expect(guest).not.toContain(inOps.id);
    // A text search reaches the same teams and no others.
    expect(idsOf(await page(f, 'guest', { q: 'Scan in' }))).toEqual([inEng.id]);
    expect(await page(f, 'guest', { teamId: pub.team.id })).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    // Someone who is no guest sees the public team they are not in, but not the private one.
    const outsider = idsOf(await page(f, 'outsider'));
    expect(outsider).toEqual(expect.arrayContaining([inPublic.id, inEng.id]));
    expect(outsider).not.toContain(inOps.id);
  });

  it('pages are stable while issues are updated', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = [] as string[];
    for (let i = 0; i < 12; i++)
      made.push((await makeIssue(db, f, f.teams.eng.id, `Scan page ${i}`)).id);
    const first = await page(f, 'owner', { limit: 5 });
    if (!first.ok) throw new Error('first page');
    expect(first.value.items).toHaveLength(5);
    expect(first.value.nextCursor).not.toBeNull();
    const seen = first.value.items.map((row) => row.id);
    const untouched = made.filter((id) => !seen.includes(id));
    // Between the pages: one row already shown is touched, and so is one not yet shown.
    const touchedSeen = seen[0] as string;
    const touchedUnseen = untouched[0] as string;
    await db.orm
      .update(issue)
      .set({ updatedAt: sql`now()` })
      .where(sql`${issue.id} in (${touchedSeen}, ${touchedUnseen})`);
    let cursor = first.value.nextCursor;
    while (cursor) {
      const next = await page(f, 'owner', { limit: 5, cursor });
      if (!next.ok) throw new Error('next page');
      seen.push(...next.value.items.map((row) => row.id));
      cursor = next.value.nextCursor;
    }
    expect(new Set(seen).size, 'a row came twice').toBe(seen.length);
    // Every row that nobody touched is there, once.
    for (const id of untouched.filter((entry) => entry !== touchedUnseen))
      expect(seen).toContain(id);
  });

  it('a cursor is untrusted text: its shape is checked, and it carries no authority', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const other = await createWorkspaceFixture(db.orm);
    for (let i = 0; i < 3; i++) await makeIssue(db, f, f.teams.eng.id, `Scan mine ${i}`);
    const theirs = [] as string[];
    for (let i = 0; i < 6; i++)
      theirs.push((await makeIssue(db, other, other.teams.eng.id, `Scan theirs ${i}`)).id);

    const bad = [
      'not a cursor!',
      '',
      Buffer.from('plain text').toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 2, d: { u: '2026-01-01T00:00:00.000000Z', i: randomUUID() } }),
      ).toString('base64url'),
      encodeCursor('a string'),
      encodeCursor({}),
      encodeCursor({ u: 'yesterday', i: randomUUID() }),
      encodeCursor({ u: '2026-01-01T00:00:00.000000Z', i: 'not-a-uuid' }),
      encodeCursor({ u: "2026-01-01T00:00:00.000000Z'; select 1 --", i: randomUUID() }),
      encodeCursor({ u: '2026-01-01T00:00:00.000000Z', i: randomUUID(), extra: 1 }),
      encodeCursor({ u: 5, i: randomUUID() }),
      // Times that do not exist: Date.parse lets them through and the database refuses them.
      encodeCursor({ u: '2026-02-30T10:00:00.000000Z', i: randomUUID() }),
      encodeCursor({ u: '0000-01-01T00:00:00.000000Z', i: randomUUID() }),
      encodeCursor({ u: '2026-12-24T24:00:00.000000Z', i: randomUUID() }),
    ];
    for (const cursor of bad) {
      expect(await page(f, 'owner', { cursor }), cursor).toMatchObject({
        ok: false,
        code: 'invalid_input',
      });
    }

    // A real cursor of the other workspace (newer rows than all of this one's): only this workspace's rows come back.
    const foreign = await page(other, 'owner', { limit: 2 });
    if (!foreign.ok || !foreign.value.nextCursor) throw new Error('foreign page');
    const mine = idsOf(await page(f, 'owner', {}));
    const answer = idsOf(await page(f, 'owner', { cursor: foreign.value.nextCursor }));
    expect(answer).toEqual(mine);
    for (const id of answer) expect(theirs).not.toContain(id);
  });

  it('refuses what is not valid: a filter with an unknown key, a day that is not one, a limit out of range', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const refused = async (input: Partial<ScanInput>) =>
      expect(await page(f, 'owner', input), JSON.stringify(input)).toMatchObject({
        ok: false,
        code: 'invalid_input',
      });
    await refused({ filter: { nope: 1 } as ViewFilter });
    await refused({ filter: { assignee: ['x'] } as ViewFilter });
    await refused({ today: '2026-13-40' });
    await refused({ today: 'tomorrow' });
    await refused({ limit: 0 });
    await refused({ limit: 501 });
    await refused({ q: 'x'.repeat(201) });
    // A NUL byte is no text the database takes: refused up front, not an error from it.
    await refused({ q: 'quo\u0000kka' });
    await refused({ filter: { text: 'bill\u0000ing' } });
  });

  it('q narrows with the words of the search, and today moves what is overdue', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const a = await makeIssue(db, f, f.teams.eng.id, 'Scan quokka report', {
      dueDate: '2026-11-20',
    });
    const b = await makeIssue(db, f, f.teams.eng.id, 'Scan other thing', { dueDate: '2026-11-20' });
    expect(idsOf(await page(f, 'owner', { q: 'quokka' }))).toEqual([a.id]);
    expect(idsOf(await page(f, 'owner', { q: 'quokka', filter: { text: 'other' } }))).toEqual([]);
    const overdue = { due: ['overdue' as const] };
    expect(new Set(idsOf(await page(f, 'owner', { filter: overdue })))).toEqual(
      new Set([a.id, b.id]),
    );
    expect(idsOf(await page(f, 'owner', { filter: overdue, today: '2026-11-19' }))).toEqual([]);
    // A team id that is no id is the answer for a team that is not there.
    expect(await page(f, 'owner', { teamId: 'not-an-id' })).toMatchObject({
      ok: false,
      code: 'not_found',
    });
  });

  it('archived issues come only when asked', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const kept = await makeIssue(db, f, f.teams.eng.id, 'Scan kept');
    const old = await makeIssue(db, f, f.teams.eng.id, 'Scan old');
    await db.orm.update(issue).set({ archivedAt: new Date() }).where(eq(issue.id, old.id));
    const live = idsOf(await page(f, 'owner', { limit: 500 }));
    expect(live).toContain(kept.id);
    expect(live).not.toContain(old.id);
    expect(idsOf(await page(f, 'owner', { includeArchived: true, limit: 500 }))).toEqual(
      expect.arrayContaining([kept.id, old.id]),
    );
  });
});
