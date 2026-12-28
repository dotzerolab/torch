// The statistics a move asks for are a help to the planner and nothing more: whatever the database answers, the run goes
// on. That they are asked for at the right moments is held by the move of `scale.test.ts`, which reads them in the plans.
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { ENOUGH_ROWS, gatherStatistics } from './statistics.ts';

const dialect = new PgDialect();

describe('statistics of the tables a move fills', () => {
  it('asks for each table, one statement each, and a refusal ends nothing', async () => {
    const asked: string[] = [];
    const orm = {
      execute: async (query: Parameters<typeof dialect.sqlToQuery>[0]) => {
        asked.push(dialect.sqlToQuery(query).sql);
        throw new Error('canceling statement due to lock timeout');
      },
    } as never;
    await expect(gatherStatistics(orm, 'staged', ENOUGH_ROWS)).resolves.toBeUndefined();
    await expect(gatherStatistics(orm, 'written', 20_000)).resolves.toBeUndefined();
    expect(asked).toEqual([
      'analyze "import_item"',
      'analyze "issue"',
      'analyze "comment"',
      'analyze "external_ref"',
    ]);
  });

  it('asks for nothing when few rows were brought: a wrong plan over them costs nothing', async () => {
    let asked = 0;
    const orm = { execute: async () => void asked++ } as never;
    await gatherStatistics(orm, 'staged', ENOUGH_ROWS - 1);
    await gatherStatistics(orm, 'written', 0);
    expect(asked).toBe(0);
  });
});
