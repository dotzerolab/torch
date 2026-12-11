// The planning rows of the endpoint world: every new id is a real row of the workspace the attempt runs in, wired as the
// permission cases expect, and another workspace holds none of them.
import {
  cycle,
  document,
  initiative,
  project,
  projectMilestone,
  projectTeam,
  projectUpdate,
} from '@torch/shared/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createWorld, ENDPOINTS, type EndpointCase, type Ids, type World } from './endpoints.ts';
import { CYCLE_ENDPOINTS } from './endpoints-cycles.ts';
import { PROJECT_ENDPOINTS } from './endpoints-projects.ts';
import { TRIAGE_ENDPOINTS } from './endpoints-triage.ts';
import { useSharedDatabase } from './shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[planning-fixtures.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const PLANNING_KEYS = [
  'cycleId',
  'privateCycleId',
  'completedCycleId',
  'projectId',
  'privateOnlyProjectId',
  'mixedProjectId',
  'milestoneId',
  'projectUpdateId',
  'ownProjectUpdateId',
  'initiativeId',
  'projectDocumentId',
] as const satisfies readonly (keyof Ids)[];

/** A case that reads every planning id, so an attempt creates all of them. */
const ALL: EndpointCase = {
  name: 'fixture probe',
  method: 'GET',
  path: (ids) => `/probe/${PLANNING_KEYS.map((key) => ids[key]).join('/')}`,
  minRole: 'guest',
};

describe('the planning seams', () => {
  it('every case of a planning module is part of ENDPOINTS, once', () => {
    for (const seam of [CYCLE_ENDPOINTS, PROJECT_ENDPOINTS, TRIAGE_ENDPOINTS]) {
      for (const c of seam) expect(ENDPOINTS.filter((entry) => entry === c)).toHaveLength(1);
    }
  });

  it('no two cases of the table share a name', () => {
    const names = ENDPOINTS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe.skipIf(!databaseUrl)('planning fixtures of the endpoint world', () => {
  const getDb = useSharedDatabase();
  let world: World;
  beforeAll(async () => {
    world = await createWorld(getDb());
  });

  it('a fresh attempt has every planning id, all different', async () => {
    const { ids } = await world.attempt(world.a, 'member', ALL);
    const values = PLANNING_KEYS.map((key) => ids[key]);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) expect(value).toMatch(/^[0-9a-f-]{36}$/);
    expect(values).not.toContain('00000000-0000-4000-8000-000000000000');
  });

  it('wires the rows as the cases expect', async () => {
    const db = getDb();
    const { ids } = await world.attempt(world.a, 'member', ALL);
    const ws = world.a;

    const cycles = await db.orm
      .select()
      .from(cycle)
      .where(inArray(cycle.id, [ids.cycleId, ids.privateCycleId, ids.completedCycleId]));
    const byId = new Map(cycles.map((row) => [row.id, row]));
    expect(byId.get(ids.cycleId)).toMatchObject({ teamId: ws.teams.eng, completedAt: null });
    expect(byId.get(ids.privateCycleId)).toMatchObject({ teamId: ws.teams.ops, completedAt: null });
    expect(byId.get(ids.completedCycleId)?.teamId).toBe(ws.teams.eng);
    expect(byId.get(ids.completedCycleId)?.completedAt).not.toBeNull();
    for (const row of cycles) expect(row.workspaceId).toBe(ws.workspaceId);

    const teamsOf = async (projectId: string) =>
      (await db.orm.select().from(projectTeam).where(eq(projectTeam.projectId, projectId)))
        .map((row) => row.teamId)
        .sort();
    expect(await teamsOf(ids.projectId)).toEqual([ws.teams.eng]);
    expect(await teamsOf(ids.privateOnlyProjectId)).toEqual([ws.teams.ops]);
    expect(await teamsOf(ids.mixedProjectId)).toEqual([ws.teams.pub, ws.teams.ops].sort());

    const [milestone] = await db.orm
      .select()
      .from(projectMilestone)
      .where(eq(projectMilestone.id, ids.milestoneId));
    expect(milestone?.projectId).toBe(ids.projectId);

    const updates = await db.orm
      .select()
      .from(projectUpdate)
      .where(inArray(projectUpdate.id, [ids.projectUpdateId, ids.ownProjectUpdateId]));
    const update = (id: string) => updates.find((row) => row.id === id);
    expect(update(ids.projectUpdateId)?.authorId).toBe(ws.ownerId);
    expect(update(ids.ownProjectUpdateId)?.authorId).toBe(ids.selfId);
    for (const row of updates) expect(row.projectId).toBe(ids.projectId);

    const [doc] = await db.orm
      .select()
      .from(document)
      .where(eq(document.id, ids.projectDocumentId));
    expect(doc).toMatchObject({ projectId: ids.projectId, teamId: ws.teams.eng });

    const [theInitiative] = await db.orm
      .select()
      .from(initiative)
      .where(eq(initiative.id, ids.initiativeId));
    expect(theInitiative?.workspaceId).toBe(ws.workspaceId);
  });

  it('a second workspace has none of the rows until its own attempt makes them, and then only its own', async () => {
    const db = getDb();
    const fresh = await createWorld(db);
    const mine = await fresh.attempt(fresh.a, 'owner', ALL);
    const otherWorkspace = fresh.b.workspaceId;
    for (const table of [cycle, project, initiative, projectMilestone, projectUpdate]) {
      const rows = await db.orm.select().from(table).where(eq(table.workspaceId, otherWorkspace));
      expect(rows, 'rows in the other workspace').toEqual([]);
    }
    const theirs = await fresh.attempt(fresh.b, 'owner', ALL);
    for (const key of PLANNING_KEYS) expect(theirs.ids[key]).not.toBe(mine.ids[key]);
    const inB = await db.orm
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.workspaceId, fresh.b.workspaceId), eq(project.id, mine.ids.projectId)));
    expect(inB).toEqual([]);
  });
});
