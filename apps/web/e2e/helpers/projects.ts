// The projects of the demo workspace: what a spec made is taken away again, and one is made through the API as a person.
import { type BrowserContext, expect } from '@playwright/test';
import { createDb } from '../../../server/src/db.ts';

async function withDb<T>(
  run: (pool: ReturnType<typeof createDb>['pool']) => Promise<T>,
): Promise<T> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    return await run(db.pool);
  } finally {
    await db.close();
  }
}

/** Takes away every project, milestone, update and initiative of the demo workspace; the issues keep no project. */
export async function clearProjects(): Promise<void> {
  await withDb(async (pool) => {
    const demo = `(select id from workspace where slug = 'demo')`;
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `update issue set project_milestone_id = null, project_id = null
          where workspace_id = ${demo} and project_id is not null`,
      );
      await client.query(
        `update document set project_id = null where workspace_id = ${demo} and project_id is not null`,
      );
      await client.query(`delete from initiative where workspace_id = ${demo}`);
      await client.query(`delete from project where workspace_id = ${demo}`);
      await client.query(
        `delete from event where workspace_id = ${demo} and type like 'project.%'`,
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  });
}

/** Makes a project as the person the context is signed in as; answers its id. */
export async function createProjectAs(
  context: BrowserContext,
  baseURL: string | undefined,
  input: { name: string; teamIds: string[] },
): Promise<string> {
  const workspaceId = process.env.E2E_DEMO_WORKSPACE_ID as string;
  const answer = await context.request.post(`/api/w/${workspaceId}/projects`, {
    data: input,
    headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' },
  });
  expect(answer.status()).toBe(201);
  return ((await answer.json()) as { project: { id: string } }).project.id;
}

/** The id of a demo team by its key. */
export async function teamIdOf(key: string): Promise<string> {
  return withDb(async (pool) => {
    const { rows } = await pool.query<{ id: string }>(
      `select id from team where key = $1 and workspace_id = (select id from workspace where slug = 'demo')`,
      [key],
    );
    return rows[0]?.id as string;
  });
}
