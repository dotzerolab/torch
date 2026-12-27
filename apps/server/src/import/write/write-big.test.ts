// The size of a real workspace: the write, publish and close steps and a second run that changes nothing, over a team of
// many issues and many comments, with the time and the memory they cost. By default a size that suits every machine; set
// `IMPORT_BIG_ISSUES` and `IMPORT_BIG_COMMENTS` (20,000 and 100,000 for the budget of the plan) to measure the real one.
import { comment, issue } from '@torch/shared/db/schema';
import { count, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { importWorld } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { createClosePhase } from './close.ts';
import { createWritePhase } from './phase.ts';
import { createPublishPhase } from './publish.ts';

const databaseUrl = process.env.DATABASE_URL;
const ISSUES = Number(process.env.IMPORT_BIG_ISSUES ?? 2_000);
const COMMENTS = Number(process.env.IMPORT_BIG_COMMENTS ?? 10_000);

describe.skipIf(!databaseUrl)(`${ISSUES} issues and ${COMMENTS} comments (Postgres)`, () => {
  const database = useSharedDatabase();

  it('are written in blocks, published, and a second run of the same objects writes nothing', async () => {
    const world = await importWorld(database(), { teams: ['team-eng'] });
    const { orm } = world.db;
    const w = world.workspaceId;
    // The world is one team; the big team is staged next to it.
    const run = world.runId;
    await orm.execute(sql`delete from import_item where run_id = ${run}::uuid`);
    const insert = (kind: string, id: string, team: string | null, payload: object) =>
      orm.execute(sql`
        insert into import_item (workspace_id, run_id, kind, external_id, team_external_id, payload)
        values (${w}::uuid, ${run}::uuid, ${kind}, ${id}, ${team}, ${JSON.stringify(payload)}::jsonb)`);
    await insert('user', 'usr-1', null, {
      id: 'usr-1',
      name: 'Big Person',
      displayName: 'big',
      email: 'big@example.test',
      active: true,
    });
    await insert('team', 'team-big', 'team-big', {
      id: 'team-big',
      key: 'BIG',
      name: 'Big',
      visibility: 'public',
      timezone: 'UTC',
      cyclesEnabled: false,
    });
    await insert('state', 'st-big', 'team-big', {
      id: 'st-big',
      name: 'Backlog',
      type: 'backlog',
      team: { id: 'team-big' },
    });
    await orm.execute(sql`
      insert into import_item (workspace_id, run_id, kind, external_id, team_external_id, payload)
      select ${w}::uuid, ${run}::uuid, 'issue', 'iss-' || n, 'team-big',
        jsonb_build_object(
          'id', 'iss-' || n, 'identifier', 'BIG-' || n, 'number', n, 'title', 'Issue number ' || n,
          'description', repeat('A paragraph of text that is a little long. ', 40),
          'priority', 0, 'url', 'https://example.test/big/issue/BIG-' || n,
          'team', jsonb_build_object('id', 'team-big'), 'state', jsonb_build_object('id', 'st-big'),
          'creator', jsonb_build_object('id', 'usr-1'), 'labelIds', '[]'::jsonb,
          'createdAt', '2025-03-01T00:00:00.000Z', 'updatedAt', '2025-03-02T00:00:00.000Z',
          'subscribers', jsonb_build_object('nodes', '[]'::jsonb),
          'stateHistory', jsonb_build_object('nodes', '[]'::jsonb))
      from generate_series(1, ${ISSUES}) as n`);
    await orm.execute(sql`
      insert into import_item (workspace_id, run_id, kind, external_id, team_external_id, payload)
      select ${w}::uuid, ${run}::uuid, 'comment', 'cmt-' || n, 'team-big',
        jsonb_build_object(
          'id', 'cmt-' || n, 'body', 'A comment of some length, number ' || n || '. ' || repeat('More words. ', 10),
          'createdAt', '2025-03-03T00:00:00.000Z', 'updatedAt', '2025-03-03T00:00:00.000Z',
          'issue', jsonb_build_object('id', 'iss-' || (1 + n % ${ISSUES}), 'team', jsonb_build_object('id', 'team-big')),
          'user', jsonb_build_object('id', 'usr-1'), 'reactions', '[]'::jsonb)
      from generate_series(1, ${COMMENTS}) as n`);

    const options = { ...world.options, teamIds: ['team-big'], confirmExposure: true };
    const heap = global.gc ? () => global.gc?.() : () => {};
    heap();
    const idle = process.memoryUsage().heapUsed;
    let peak = idle;
    const sample = () => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    };
    const pipeline = async (runId: string) => {
      const started = Date.now();
      const ctx = () => world.context({}, runId, options);
      await createWritePhase({ afterBatch: sample })(await ctx());
      await createPublishPhase({ afterTeam: sample })(await ctx());
      await createClosePhase({ afterStaging: sample })(await ctx());
      return Date.now() - started;
    };

    const firstRun = await world.again('import', options);
    const first = await pipeline(firstRun);
    const written = await orm.select({ n: count() }).from(issue).where(eq(issue.workspaceId, w));
    expect(written[0]?.n).toBeGreaterThanOrEqual(ISSUES);
    const comments = await orm
      .select({ n: count() })
      .from(comment)
      .where(eq(comment.workspaceId, w));
    expect(comments[0]?.n).toBe(COMMENTS);

    // The second run: the same objects again, nothing changed at either end. The close of the first removed the staged
    // copy, so it is made again from the first copy of the world.
    const next = await world.again('import', options);
    const again = await pipeline(next);
    const rows = await orm.execute<{ n: number }>(
      sql`select count(*)::int as n from import_item where run_id = ${next}::uuid`,
    );
    console.log(
      `BIG ${ISSUES} issues, ${COMMENTS} comments: first run ${first} ms; second run (nothing changed) ${again} ms; heap peak ${Math.round((peak - idle) / 1048576)} MB above idle`,
    );
    expect(rows.rows[0]?.n).toBe(0);
    expect((peak - idle) / 1048576).toBeLessThan(400);
  }, 3_000_000);
});
