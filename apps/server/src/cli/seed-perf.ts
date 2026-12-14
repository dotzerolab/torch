// Performance seed: one workspace "perf" with one team holding 10,000 issues and two members (and 500 projects over
// two teams for the roadmap), the size the sync bar
// is measured at (docs/design.md section 14), with labels, estimates, due dates and sub-issues on them. Deterministic (titles, states, priorities and assignees come from the
// issue number) and opt-in like the dev seed: it refuses to run unless the database and the app are on this machine.
// `pnpm --filter @torch/server db:seed-perf` (after `db:migrate`). Idempotent.
import {
  initiative,
  initiativeProject,
  issue,
  label,
  member,
  projectMilestone,
  project as projectTable,
  projectTeam,
  team,
  teamMember,
  workflowState,
  workspace,
} from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import { and, eq, like, sql } from 'drizzle-orm';
import { assertSeedAllowed } from '../db/seed.ts';
import { createDb, type Orm, type Tx } from '../db.ts';

export const PERF_WORKSPACE_SLUG = 'perf';
export const PERF_ISSUES = 10_000;
/** The projects and initiatives the roadmap is measured on. */
export const PERF_PROJECTS = 500;
export const PERF_INITIATIVES = 8;
const INSERT_CHUNK = 500;

// What the views are measured on besides plain issues. Everything comes from the issue number, so two runs (and two
// machines) see the same data: a label on every third issue, an estimate on every second, a due date on every fifth,
// and every fiftieth issue is a sub-issue of the one before it.
const LABEL_GROUP = { name: 'Kind', color: '#a78bfa' };
const GROUPED_LABELS = [
  { name: 'Bug', color: '#ef4444' },
  { name: 'Feature', color: '#3b82f6' },
];
const LOOSE_LABELS = [
  { name: 'Design', color: '#ec4899' },
  { name: 'Docs', color: '#14b8a6' },
  { name: 'Performance', color: '#f59e0b' },
];
const ESTIMATES = [1, 2, 3, 5, 8];
// The words of the descriptions: everyday engineering words, so a search for one finds a share of the described issues.
const DESCRIPTION_WORDS = [
  'migration',
  'queue',
  'retry',
  'timeout',
  'login',
  'invoice',
  'search',
  'index',
  'cache',
  'deploy',
  'rollback',
  'webhook',
  'permission',
  'dashboard',
  'export',
  'import',
  'sync',
  'offline',
  'mobile',
  'report',
  'billing',
  'notification',
  'upload',
  'session',
  'token',
  'schema',
  'latency',
  'backlog',
  'release',
  'review',
];
const FIRST_DUE_DAY = '2026-12-01';

/**
 * Adds what the 10k views need to a performance team, whatever is missing and nothing twice: six labels (one group with
 * two labels), a label on every third issue, estimates, due dates, sub-issues and descriptions (about 300 characters on
 * every seventh issue, and 5 to 20 KB on every five-hundredth, as long ones are what a search has to read). Safe to run
 * on every start.
 */
async function enrich(tx: Tx, workspaceId: string, teamId: string): Promise<void> {
  const named = async (name: string) =>
    (
      await tx
        .select({ id: label.id })
        .from(label)
        .where(and(eq(label.teamId, teamId), eq(label.name, name)))
    )[0]?.id;
  const ensure = async (
    spec: { name: string; color: string },
    extra: { isGroup?: boolean; parentId?: string } = {},
  ): Promise<string> => {
    const existing = await named(spec.name);
    if (existing) return existing;
    const [created] = await tx
      .insert(label)
      .values({ workspaceId, teamId, ...spec, ...extra })
      .returning({ id: label.id });
    if (!created) throw new Error('label insert returned no row');
    return created.id;
  };

  const group = await ensure(LABEL_GROUP, { isGroup: true });
  const usable = [
    ...(await Promise.all(GROUPED_LABELS.map((spec) => ensure(spec, { parentId: group })))),
    ...(await Promise.all(LOOSE_LABELS.map((spec) => ensure(spec)))),
  ];

  const ids = sql.join(
    usable.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  await tx.execute(sql`
    insert into issue_label (workspace_id, team_id, issue_id, label_id)
    select i.workspace_id, i.team_id, i.id, (array[${ids}])[(i.number / 3) % ${sql.raw(String(usable.length))} + 1]
      from issue i
     where i.team_id = ${teamId} and i.number % 3 = 0
    on conflict do nothing`);
  await tx.execute(sql`
    update issue set estimate = (array[${sql.raw(ESTIMATES.join(', '))}]::smallint[])[number % ${sql.raw(String(ESTIMATES.length))} + 1]
     where team_id = ${teamId} and number % 2 = 0 and estimate is null`);
  await tx.execute(sql`
    update issue set due_date = ${FIRST_DUE_DAY}::date + (number % 40)
     where team_id = ${teamId} and number % 5 = 0 and due_date is null`);
  // Words come from the issue number, so a description is the same on every machine. The long ones go first: an issue
  // that is both gets a long description, and nothing is written over a description that is already there.
  const words = sql`array[${sql.raw(DESCRIPTION_WORDS.map((word) => `'${word}'`).join(', '))}]::text[]`;
  const wordCount = sql.raw(String(DESCRIPTION_WORDS.length));
  await tx.execute(sql`
    update issue set description = 'Notes on PERF issue ' || number || ': ' || (
      select string_agg((${words})[(issue.number * 7 + g * 13) % ${wordCount} + 1], ' ')
        from generate_series(1, 700 + ((issue.number / 500) % 5) * 500) g)
     where team_id = ${teamId} and number % 500 = 0 and description = ''`);
  await tx.execute(sql`
    update issue set description = 'Notes on PERF issue ' || number || ': ' || (
      select string_agg((${words})[(issue.number * 7 + g * 13) % ${wordCount} + 1], ' ')
        from generate_series(1, 42) g)
     where team_id = ${teamId} and number % 7 = 0 and description = ''`);
  await tx.execute(sql`
    update issue child set parent_id = parent.id
      from issue parent
     where child.team_id = ${teamId} and child.number % 50 = 0 and child.parent_id is null
       and parent.team_id = child.team_id and parent.number = child.number - 1`);
  // The planner's statistics, as autovacuum has them a minute after a bulk load: a search measured right after the seed
  // must not be measured on a table the planner has never looked at.
  await tx.execute(sql`analyze issue`);
}

const PROJECT_NAME = 'Perf project ';
const STATUSES = [
  'started',
  'started',
  'planned',
  'backlog',
  'completed',
  'paused',
  'canceled',
] as const;
const HEALTHS = ['on_track', 'at_risk', 'off_track'] as const;
const DAY_MS = 86_400_000;
const FIRST_PROJECT_DAY = Date.UTC(2026, 0, 1);
const dayString = (offset: number) =>
  new Date(FIRST_PROJECT_DAY + offset * DAY_MS).toISOString().slice(0, 10);
const projectName = (n: number) => `${PROJECT_NAME}${String(n).padStart(3, '0')}`;

/** What project `n` is, from the number alone: no dates for every tenth, a lead for two in three, and so on. */
function projectSpec(n: number, owner: string, other: string) {
  const start = (n * 37) % 900;
  const dated = n % 10 !== 0;
  const healthy = n % 3 !== 0;
  return {
    name: projectName(n),
    status: STATUSES[n % STATUSES.length] ?? 'started',
    leadId: healthy ? (n % 2 === 0 ? owner : other) : null,
    startDate: dated ? dayString(start) : null,
    targetDate: dated ? dayString(start + 14 + ((n * 11) % 120)) : null,
    health: healthy ? (HEALTHS[n % HEALTHS.length] ?? 'on_track') : null,
    healthAt: healthy ? new Date('2026-12-01T09:00:00Z') : null,
  };
}

/**
 * Adds the roadmap's workload next to the issues: a second team (PERF2, no issues), 500 projects, three milestones on every
 * second one, eight initiatives, and a project on every 25th issue so the progress aggregate has work. Everything comes
 * from the project number (status, lead, health, dates spread over 2026 to 2028, a tenth with no dates, a second team on
 * every fifth, a second initiative on every seventh), and each piece is added only where it is missing, so a second run
 * changes nothing. The issues themselves are not touched except for their project.
 *
 * The rows are written here, as test data: the visibility rule of projects is for what people read, so nothing in this
 * file reads the table in a query of its own (the ids come from what the inserts return and from the names).
 */
async function enrichProjects(
  tx: Tx,
  workspaceId: string,
  teamId: string,
  projects: number,
): Promise<void> {
  const people = await tx
    .select({ id: member.id, email: member.email })
    .from(member)
    .where(eq(member.workspaceId, workspaceId));
  const owner = people.find((person) => person.email === 'owner@example.test');
  const other = people.find((person) => person.email === 'member@example.test');
  if (!owner || !other) return;

  let [second] = await tx
    .select({ id: team.id })
    .from(team)
    .where(and(eq(team.workspaceId, workspaceId), eq(team.key, 'PERF2')))
    .limit(1);
  if (!second) {
    [second] = await tx
      .insert(team)
      .values({ workspaceId, key: 'PERF2', name: 'Performance 2', private: false })
      .returning({ id: team.id });
  }
  if (!second) throw new Error('team insert returned no row');
  const secondId = second.id;
  await tx
    .insert(teamMember)
    .values([owner, other].map((m) => ({ workspaceId, teamId: secondId, memberId: m.id })))
    .onConflictDoNothing();
  const [hasStates] = await tx
    .select({ id: workflowState.id })
    .from(workflowState)
    .where(eq(workflowState.teamId, secondId))
    .limit(1);
  if (!hasStates) {
    await tx
      .insert(workflowState)
      .values(
        defaultWorkflowStates().map((state) => ({ workspaceId, teamId: secondId, ...state })),
      );
  }

  // The projects, the milestones and the initiatives: each one that is not there yet, found by its name.
  const ws = sql`${workspaceId}::uuid`;
  const found = await tx
    .select({ id: projectTable.id, name: projectTable.name })
    .from(projectTable)
    .where(
      and(eq(projectTable.workspaceId, workspaceId), like(projectTable.name, `${PROJECT_NAME}%`)),
    );
  const idOf = new Map(found.map((row) => [row.name, row.id]));
  const missing = Array.from({ length: projects }, (_, index) => index + 1).filter(
    (n) => !idOf.has(projectName(n)),
  );
  for (let start = 0; start < missing.length; start += INSERT_CHUNK) {
    const made = await tx
      .insert(projectTable)
      .values(
        missing.slice(start, start + INSERT_CHUNK).map((n) => ({
          workspaceId,
          createdBy: owner.id,
          ...projectSpec(n, owner.id, other.id),
        })),
      )
      .returning({ id: projectTable.id, name: projectTable.name });
    for (const row of made) idOf.set(row.name, row.id);
  }
  const everyProject = Array.from({ length: projects }, (_, index) => index + 1).flatMap((n) => {
    const id = idOf.get(projectName(n));
    return id ? [{ n, id }] : [];
  });

  await tx
    .insert(projectTeam)
    .values(
      everyProject.flatMap(({ n, id }) => [
        { workspaceId, projectId: id, teamId },
        ...(n % 5 === 0 ? [{ workspaceId, projectId: id, teamId: secondId }] : []),
      ]),
    )
    .onConflictDoNothing();

  const haveMilestones = new Set(
    (
      await tx.execute<{ project_id: string; name: string }>(
        sql`select project_id, name from project_milestone where workspace_id = ${ws}`,
      )
    ).rows.map((row) => `${row.project_id}/${row.name}`),
  );
  const milestones = everyProject
    .filter(({ n }) => n % 2 === 0)
    .flatMap(({ n, id }) => {
      const spec = projectSpec(n, owner.id, other.id);
      const length =
        spec.startDate && spec.targetDate
          ? Math.round((Date.parse(spec.targetDate) - Date.parse(spec.startDate)) / DAY_MS)
          : 0;
      return [1, 2, 3].flatMap((k) =>
        haveMilestones.has(`${id}/Milestone ${k}`)
          ? []
          : [
              {
                workspaceId,
                projectId: id,
                name: `Milestone ${k}`,
                targetDate: spec.startDate
                  ? dayString(
                      Math.round((Date.parse(spec.startDate) - FIRST_PROJECT_DAY) / DAY_MS) +
                        Math.floor((length * k) / 4),
                    )
                  : null,
                sortOrder: k,
              },
            ],
      );
    });
  for (let start = 0; start < milestones.length; start += INSERT_CHUNK) {
    await tx.insert(projectMilestone).values(milestones.slice(start, start + INSERT_CHUNK));
  }

  const initiativeIds: string[] = [];
  for (let n = 1; n <= PERF_INITIATIVES; n += 1) {
    const name = `Perf initiative ${n}`;
    const [existing] = await tx
      .select({ id: initiative.id })
      .from(initiative)
      .where(and(eq(initiative.workspaceId, workspaceId), eq(initiative.name, name)))
      .limit(1);
    if (existing) {
      initiativeIds.push(existing.id);
      continue;
    }
    const [made] = await tx
      .insert(initiative)
      .values({ workspaceId, name, ownerId: owner.id, targetDate: dayString(395 + n * 60) })
      .returning({ id: initiative.id });
    if (!made) throw new Error('initiative insert returned no row');
    initiativeIds.push(made.id);
  }
  await tx
    .insert(initiativeProject)
    .values(
      everyProject.flatMap(({ n, id }) => {
        const firstId = initiativeIds[n % PERF_INITIATIVES];
        const secondInitiative = initiativeIds[(n + 3) % PERF_INITIATIVES];
        return [
          ...(firstId ? [{ workspaceId, initiativeId: firstId, projectId: id }] : []),
          ...(n % 7 === 0 && secondInitiative
            ? [{ workspaceId, initiativeId: secondInitiative, projectId: id }]
            : []),
        ];
      }),
    )
    .onConflictDoNothing();

  // Every 25th issue goes into a project (its number sets which), where it has none.
  const wanted = await tx.execute<{ number: number }>(
    sql`select number from issue where team_id = ${teamId}::uuid and number % 25 = 0 and project_id is null`,
  );
  const pairs = wanted.rows.flatMap((row) => {
    const id = idOf.get(projectName((Math.floor(row.number / 25) % projects) + 1));
    return id ? [sql`(${row.number}::int, ${id}::uuid)`] : [];
  });
  if (pairs.length > 0) {
    await tx.execute(sql`
      update issue set project_id = v.project_id
        from (values ${sql.join(pairs, sql`, `)}) as v(number, project_id)
       where issue.team_id = ${teamId}::uuid and issue.number = v.number`);
  }
  await tx.execute(sql`analyze project`);
}

export async function seedPerf(
  orm: Orm,
  opts: { issues?: number; projects?: number; allowRemote?: boolean } = {},
): Promise<{ created: boolean; workspaceSlug: typeof PERF_WORKSPACE_SLUG }> {
  assertSeedAllowed(opts.allowRemote ?? false);
  const issues = opts.issues ?? PERF_ISSUES;
  const projects = opts.projects ?? PERF_PROJECTS;
  if (!Number.isInteger(issues) || issues < 1) {
    throw new Error(`issues must be a positive integer, got ${issues}`);
  }

  return orm.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.slug, PERF_WORKSPACE_SLUG))
      .limit(1);
    if (existing) {
      const [perfTeam] = await tx
        .select({ id: team.id })
        .from(team)
        .where(and(eq(team.workspaceId, existing.id), eq(team.key, 'PERF')))
        .limit(1);
      if (perfTeam) {
        await enrich(tx, existing.id, perfTeam.id);
        await enrichProjects(tx, existing.id, perfTeam.id, projects);
      }
      return { created: false, workspaceSlug: PERF_WORKSPACE_SLUG };
    }

    const [ws] = await tx
      .insert(workspace)
      .values({ name: 'Performance', slug: PERF_WORKSPACE_SLUG })
      .returning();
    if (!ws) throw new Error('workspace insert returned no row');
    const [owner, other] = await tx
      .insert(member)
      .values([
        {
          workspaceId: ws.id,
          email: 'owner@example.test',
          name: 'Owner Example',
          handle: 'owner',
          role: 'owner' as const,
        },
        {
          workspaceId: ws.id,
          email: 'member@example.test',
          name: 'Member Example',
          handle: 'member',
          role: 'member' as const,
        },
      ])
      .returning();
    const [perf] = await tx
      .insert(team)
      .values({ workspaceId: ws.id, key: 'PERF', name: 'Performance', private: false })
      .returning();
    if (!owner || !other || !perf) throw new Error('seed insert returned no rows');
    await tx
      .insert(teamMember)
      .values([owner, other].map((m) => ({ workspaceId: ws.id, teamId: perf.id, memberId: m.id })));
    const states = await tx
      .insert(workflowState)
      .values(
        defaultWorkflowStates().map((state) => ({
          workspaceId: ws.id,
          teamId: perf.id,
          ...state,
        })),
      )
      .returning();
    const fallbackState = states[0];
    if (!fallbackState) throw new Error('workflow state insert returned no rows');

    for (let start = 0; start < issues; start += INSERT_CHUNK) {
      const count = Math.min(INSERT_CHUNK, issues - start);
      await tx.insert(issue).values(
        Array.from({ length: count }, (_, offset) => {
          const index = start + offset;
          return {
            workspaceId: ws.id,
            teamId: perf.id,
            number: index + 1,
            title: `PERF issue ${index + 1}`,
            stateId: (states[index % states.length] ?? fallbackState).id,
            priority: index % 5,
            assigneeId: index % 3 === 0 ? null : (index % 2 === 0 ? owner : other).id,
            creatorId: owner.id,
          };
        }),
      );
    }
    await tx.update(team).set({ issueCounter: issues }).where(eq(team.id, perf.id));
    await enrich(tx, ws.id, perf.id);
    await enrichProjects(tx, ws.id, perf.id, projects);
    return { created: true, workspaceSlug: PERF_WORKSPACE_SLUG };
  });
}

if (import.meta.main) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set (see .env.example)');
    process.exit(1);
  }
  const db = createDb(databaseUrl);
  try {
    const result = await seedPerf(db.orm, { allowRemote: process.argv.includes('--allow-remote') });
    console.info(
      result.created
        ? `performance workspace created (${PERF_ISSUES} issues, ${PERF_PROJECTS} projects); sign in as owner@example.test`
        : 'performance workspace already exists, labels, estimates, due dates, sub-issues and projects added where missing',
    );
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
