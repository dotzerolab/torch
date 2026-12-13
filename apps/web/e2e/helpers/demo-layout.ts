// The demo workspace as `seedDev` creates it, restored after the specs that change it (invite a person, create a
// team, move memberships, deactivate) and before every run, so no spec sees what an earlier one left behind.
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import { createDb } from '../../../server/src/db.ts';

const SEEDED = ['owner', 'admin', 'member', 'guest', 'outsider'].map(
  (role) => `${role}@example.test`,
);

/** The demo workspace as `seedDev` creates it: five members, ENG (public) and OPS (private), their memberships. */
export async function restoreDemoLayout(pool: ReturnType<typeof createDb>['pool']): Promise<void> {
  const demo = `(select id from workspace where slug = 'demo')`;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`delete from audit_log where workspace_id = ${demo}`);
    await client.query(`delete from invite where workspace_id = ${demo}`);
    await client.query(`delete from issue_template where workspace_id = ${demo}`);
    await client.query(`delete from team_member where workspace_id = ${demo}`);
    await client.query(
      `delete from workflow_state where workspace_id = ${demo}
          and team_id in (select id from team where workspace_id = ${demo} and key not in ('ENG', 'OPS'))`,
    );
    await client.query(
      `delete from team where workspace_id = ${demo} and key not in ('ENG', 'OPS')`,
    );
    await client.query(
      `delete from member where workspace_id = ${demo} and email <> all ($1::text[])`,
      [SEEDED],
    );
    await client.query(
      `update member set deactivated_at = null, locale = 'en',
              handle = split_part(email, '@', 1),
              name = initcap(split_part(email, '@', 1)) || ' Example',
              role = case when email = 'outsider@example.test' then 'member' else split_part(email, '@', 1) end::member_role
        where workspace_id = ${demo}`,
    );
    await client.query(`update team set private = (key = 'OPS') where workspace_id = ${demo}`);
    await client.query(
      `insert into team_member (workspace_id, team_id, member_id)
       select t.workspace_id, t.id, m.id
         from team t join member m on m.workspace_id = t.workspace_id
        where t.workspace_id = ${demo}
          and ((t.key = 'ENG' and m.email in ('owner@example.test', 'admin@example.test', 'member@example.test', 'guest@example.test'))
            or (t.key = 'OPS' and m.email in ('owner@example.test', 'member@example.test')))`,
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Opens its own connection: for a spec's `afterAll`. */
export async function restoreDemoLayoutNow(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    await restoreDemoLayout(db.pool);
  } finally {
    await db.close();
  }
}

/** How many issues `seedDev` makes in each team of the demo workspace: the next one created is the number after it. */
export const SEEDED_ISSUES = 50;

/**
 * Takes the demo workspace back to the issues `seedDev` made: deletes every issue a spec created (their activity, events and
 * stored answers with them), puts each team's counter back, and removes the saved views and the labels the specs made.
 */
export async function restoreDemoIssues(pool: ReturnType<typeof createDb>['pool']): Promise<void> {
  const demo = `(select id from workspace where slug = 'demo')`;
  const created = `(select id from issue where workspace_id = ${demo} and number > ${SEEDED_ISSUES})`;
  const client = await pool.connect();
  try {
    await client.query('begin');
    // The cycles a spec made (the demo teams start with cycles off and none).
    await client.query(
      `update issue set cycle_id = null where workspace_id = ${demo} and cycle_id is not null`,
    );
    await client.query(`delete from cycle_day where workspace_id = ${demo}`);
    await client.query(`delete from cycle where workspace_id = ${demo}`);
    await client.query(`update team set cycles_enabled = false where workspace_id = ${demo}`);
    await client.query(
      `update issue set parent_id = null where workspace_id = ${demo} and parent_id in ${created}`,
    );
    await client.query(
      `delete from event where workspace_id = ${demo} and subject_type = 'issue' and subject_id in ${created}`,
    );
    await client.query(
      `delete from issue_activity where workspace_id = ${demo} and issue_id in ${created}`,
    );
    await client.query(
      `delete from issue where workspace_id = ${demo} and number > ${SEEDED_ISSUES}`,
    );
    await client.query(
      `update team set issue_counter = ${SEEDED_ISSUES} where workspace_id = ${demo} and key in ('ENG', 'OPS')`,
    );
    // The six default states of each demo team, as `seedDev` made them: a spec that stopped half way leaves one archived,
    // moved or renamed, and an extra one. They come back first, because the issues below are put into them.
    const defaults = defaultWorkflowStates();
    const stateNames = defaults.map((state) => state.name);
    const stateTypes = defaults.map((state) => state.type);
    await client.query(
      `update workflow_state s set position = d.position, color = d.color, archived_at = null
         from team t, unnest($1::text[], $2::text[], $3::int[], $4::text[]) d(name, type, position, color)
        where s.team_id = t.id and t.workspace_id = ${demo} and t.key in ('ENG', 'OPS')
          and s.name = d.name and s.type::text = d.type`,
      [
        stateNames,
        stateTypes,
        defaults.map((state) => state.position),
        defaults.map((state) => state.color),
      ],
    );
    // The state, priority, assignee and order `seedDev` gave each issue (see its `insertIssues`), for the specs that change them.
    for (const [key, assignable] of [
      ['ENG', ['owner', 'admin', 'member']],
      ['OPS', ['owner', 'member']],
    ] as const) {
      await client.query(
        `update issue i
            set sort_order = 0,
                state_id = (select s.id from workflow_state s
                             where s.team_id = i.team_id and s.archived_at is null
                               and s.type = (array['backlog', 'unstarted', 'started', 'completed', 'canceled'])[((i.number - 1) % 5) + 1]::workflow_state_type
                             order by s.position limit 1),
                priority = (i.number - 1) % 5,
                assignee_id = case when (i.number - 1) % 4 = 0 then null else
                  (select m.id from member m
                    where m.workspace_id = i.workspace_id
                      and m.email = ($2::text[])[((i.number - 1) % $3) + 1]) end
          where i.workspace_id = ${demo}
            and i.team_id = (select id from team where workspace_id = ${demo} and key = $1)
            and i.number <= ${SEEDED_ISSUES}`,
        [key, assignable.map((role) => `${role}@example.test`), assignable.length],
      );
    }
    // Extra states go once the issues no longer point at them.
    await client.query(
      `delete from workflow_state s using team t
        where s.team_id = t.id and t.workspace_id = ${demo} and t.key in ('ENG', 'OPS')
          and not exists (select 1 from unnest($1::text[], $2::text[]) d(name, type)
                           where d.name = s.name and d.type = s.type::text)
          and not exists (select 1 from issue i where i.state_id = s.id)`,
      [stateNames, stateTypes],
    );
    await client.query(`delete from idempotency_key where workspace_id = ${demo}`);
    await client.query(`delete from saved_view where workspace_id = ${demo}`);
    await client.query(`delete from issue_template where workspace_id = ${demo}`);
    await client.query(
      `delete from issue_label where workspace_id = ${demo} and label_id in (select id from label where workspace_id = ${demo} and name like 'e2e %')`,
    );
    await client.query(`delete from label where workspace_id = ${demo} and name like 'e2e %'`);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Opens its own connection: for a spec's `afterAll`. */
export async function restoreDemoIssuesNow(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    await restoreDemoIssues(db.pool);
  } finally {
    await db.close();
  }
}
