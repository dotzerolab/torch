// Statistics for the tables a move has just filled.
//
// A first import goes into a database that has never counted these tables: the server's own vacuum looks at a table up to
// a minute after it was filled, and the import reads it at once. Without statistics the planner takes a list of
// references for a single row, or reads the staged copy through the index of the reading order, and a step that should
// read one page of rows reads every row, once for each page. So the import asks for the statistics itself, when it has
// filled a table. No query shape avoids this: two indexes look alike to a planner that knows nothing of the table.
import { sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';

const TABLES = {
  /** What the fetch writes. */
  staged: ['import_item'],
  /** What the large stages of the write fill, and everything after them looks up. */
  written: ['issue', 'comment', 'external_ref'],
} as const;

/**
 * The rows that must just have been brought for statistics to be worth asking: over fewer, a wrong plan costs nothing,
 * while ANALYZE costs the same pass after pass.
 */
export const ENOUGH_ROWS = 1_000;

/**
 * Outside a transaction, one table at a time. It only reads a sample, and it must never end a run: a role that does not
 * own a table is warned and skipped by the database, and any other refusal leaves the statistics to the server.
 */
export async function gatherStatistics(
  orm: Pick<Orm, 'execute'>,
  filled: keyof typeof TABLES,
  rows: number,
): Promise<void> {
  if (rows < ENOUGH_ROWS) return;
  for (const table of TABLES[filled]) {
    try {
      await orm.execute(sql`analyze ${sql.identifier(table)}`);
    } catch {
      // The server's own vacuum gathers them within the minute; the run goes on with what there is.
    }
  }
}
