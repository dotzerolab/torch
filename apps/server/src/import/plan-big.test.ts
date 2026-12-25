import { importItem } from '@torch/shared/db/schema';
import { count, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { smallWorld } from '../test/linear/fixtures.ts';
import { startTestRun } from '../test/linear/phase-context.ts';
import { contextFor, prepareWorkspace, runRow } from '../test/linear/plan-run.ts';
import { startFakeLinear } from '../test/linear/server.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createPlanPhase } from './plan.ts';

const databaseUrl = process.env.DATABASE_URL;
const ISSUES = 20_000;

describe.skipIf(!databaseUrl)('a dry run of 20,000 issues', () => {
  const database = useSharedDatabase();

  it('reads blocks of 500 and keeps no list of the objects', async () => {
    const db = database();
    const fake = await startFakeLinear(smallWorld());
    let runId: string;
    let workspaceId: string;
    try {
      const run = await startTestRun(db, fake, { teamIds: ['team-big'] });
      runId = run.runId;
      workspaceId = run.fixture.workspaceId;
      await prepareWorkspace(db.orm, {
        run,
        items: [],
        organization: fake.world.organization,
        fileHosts: [],
      });
    } finally {
      await fake.stop();
    }
    const insert = (kind: string, id: string, team: string | null, payload: string) =>
      db.orm.execute(sql`
        insert into import_item (workspace_id, run_id, kind, external_id, team_external_id, payload)
        values (${workspaceId}::uuid, ${runId}::uuid, ${kind}, ${id}, ${team}, ${payload}::jsonb)`);
    await insert(
      'user',
      'usr-1',
      null,
      JSON.stringify({
        id: 'usr-1',
        name: 'Big Person',
        displayName: 'big',
        email: 'big@example.test',
        active: true,
      }),
    );
    await insert(
      'team',
      'team-big',
      'team-big',
      JSON.stringify({
        id: 'team-big',
        key: 'BIG',
        name: 'Big',
        visibility: 'public',
        timezone: 'UTC',
        cyclesEnabled: false,
      }),
    );
    await insert(
      'state',
      'st-big',
      'team-big',
      JSON.stringify({ id: 'st-big', name: 'Backlog', type: 'backlog', team: { id: 'team-big' } }),
    );
    await db.orm.execute(sql`
      insert into import_item (workspace_id, run_id, kind, external_id, team_external_id, payload)
      select ${workspaceId}::uuid, ${runId}::uuid, 'issue', 'iss-' || n, 'team-big',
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
    const [staged] = await db.orm
      .select({ n: count() })
      .from(importItem)
      .where(eq(importItem.runId, runId));
    expect(staged?.n).toBe(ISSUES + 3);

    const blocks: { kind: string; rows: number }[] = [];
    const start = process.memoryUsage().heapUsed;
    let peak = start;
    const phase = createPlanPhase({
      onBlock: (b) => {
        blocks.push(b);
        peak = Math.max(peak, process.memoryUsage().heapUsed);
      },
    });
    const options = {
      teamIds: ['team-big'],
      privateTeamIds: [],
      emailOverrides: {},
      workspaceDocumentsTeamId: null,
      conflicts: 'keep_local' as const,
      confirmExposure: true,
    };
    await phase(await contextFor(db.orm, runId, options));

    const issueBlocks = blocks.filter((b) => b.kind === 'issue');
    expect(Math.max(...blocks.map((b) => b.rows))).toBeLessThanOrEqual(500);
    expect(issueBlocks.length).toBe(ISSUES / 500);
    expect(blocks.reduce((n, b) => n + (b.kind === 'issue' ? b.rows : 0), 0)).toBe(ISSUES);
    // About 1 KB of text per issue is 20 MB; a list of every object as the mapping holds it would cost several times
    // that. The lookups kept (one identifier per issue) are a few MB.
    expect(peak - start).toBeLessThan(150 * 1024 * 1024);

    const row = await runRow(db.orm, runId);
    const summary = row.summary as { counts: { issue: Record<string, number> } };
    expect(summary.counts.issue).toMatchObject({ found: ISSUES, create: ISSUES, skipped: 0 });
    expect(row.progress).toMatchObject({ done: ISSUES + 1 + 1, total: ISSUES + 3 });
  }, 180_000);
});
