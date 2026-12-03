import { createDb } from '../../../server/src/db.ts';

/** Gives the demo team ENG one template (and no other), written straight to the database. */
export async function seedEngTemplate(name: string): Promise<void> {
  const workspaceId = process.env.E2E_DEMO_WORKSPACE_ID as string;
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const team = await db.pool.query<{ id: string }>(
      `select id from team where workspace_id = $1 and key = 'ENG'`,
      [workspaceId],
    );
    const teamId = team.rows[0]?.id;
    if (!teamId) throw new Error('no ENG team in the demo workspace');
    await db.pool.query(`delete from issue_template where workspace_id = $1 and team_id = $2`, [
      workspaceId,
      teamId,
    ]);
    await db.pool.query(
      `insert into issue_template (workspace_id, team_id, name, fields)
       values ($1, $2, $3, $4::jsonb)`,
      [
        workspaceId,
        teamId,
        name,
        JSON.stringify({ priority: 2, description: 'Steps to reproduce' }),
      ],
    );
  } finally {
    await db.close();
  }
}

/** Removes every template of the demo workspace, so the next spec starts without one. */
export async function clearTemplates(): Promise<void> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query(`delete from issue_template where workspace_id = $1`, [
      process.env.E2E_DEMO_WORKSPACE_ID as string,
    ]);
  } finally {
    await db.close();
  }
}
