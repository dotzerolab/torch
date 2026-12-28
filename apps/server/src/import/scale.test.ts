// A workspace of some size moved through the routes into a new database, then moved again: everything arrives, every
// lookup reads about what it asks for, and the second run writes nothing. No time budget here (CI's machines say nothing
// about the owner's): `pnpm import:perf` measures the size of a real move.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BigSize, bigTeamIds, bigWorld, SMALL } from '../test/linear/big.ts';
import { type Move, startMove } from '../test/linear/move.ts';
import { writeFingerprint } from '../test/linear/write-run.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';

const databaseUrl = process.env.DATABASE_URL;

/** Enough issues and references that a lookup which reads them all, page after page, stands out. */
const SIZE: BigSize = { ...SMALL, largest: 2_000, issues: 5_000, comments: 20_000 };
/** What a lookup may read beyond twice its list: a page of the import, which the planner may rightly prefer to read. */
const PAGE = 2_500;

type Node = Record<string, unknown> & { Plans?: Node[] };

/**
 * Every row a scan of a table looked at, those it then threw away included; a scan run again for each row of another
 * counts at least once each time, found or not.
 */
function rowsExamined(node: Node): number {
  const each =
    Number(node['Actual Rows'] ?? 0) +
    Number(node['Rows Removed by Filter'] ?? 0) +
    Number(node['Rows Removed by Index Recheck'] ?? 0);
  const own = node['Relation Name'] ? Math.max(1, each) * Number(node['Actual Loops'] ?? 0) : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsExamined(child), 0);
}

/** A read of the tables a move fills, for a list of things: the staged copy, the references, the comments. */
const isLookup = (text: string): boolean =>
  /^\s*select/i.test(text) &&
  /import_item|external_ref|from comment c/.test(text) &&
  /= any\s*\(|\bin \(\$|jsonb_array_elements_text/i.test(text) &&
  // A count, or the highest number of each team, reads a whole kind by design.
  !/count\(\*\)|max\(/.test(text);

/** How many things the list of a statement holds: its parameters, or the items of the JSON array it was given. */
const asked = (values: unknown[]): number =>
  Math.max(
    values.length,
    ...values.map((v) => (typeof v === 'string' && v.startsWith('[') ? JSON.parse(v).length : 0)),
  );

describe.skipIf(!databaseUrl)(`a move of ${SIZE.issues} issues (Postgres)`, () => {
  const database = useSharedDatabase();
  let m: Move;

  beforeAll(async () => {
    // A new database, held in the state of its first minutes: nothing counts its tables unless the import asks for it.
    for (const table of ['import_item', 'external_ref', 'comment', 'issue'])
      await database().pool.query(`alter table ${table} set (autovacuum_enabled = false)`);
    m = await startMove(database(), bigWorld(SIZE), { still: true });
    // The source's hourly quota is for one read an hour; four reads in a row here would end in the wait for it.
    m.fake.faults.intercept = () => ({
      quota: { requestsRemaining: 5_000, complexityRemaining: 3_000_000 },
    });
  });
  afterAll(async () => {
    await m.stop();
  });

  it('brings everything, reads what it asks for, and a second run writes nothing', async () => {
    const choice = m.options(bigTeamIds(SIZE));
    let checked = 0;
    const wide: string[] = [];
    const spy = spyOnPool(m.db.pool, {
      before: async (text, run, values) => {
        if (!isLookup(text)) return;
        const explained = (await run(`explain (analyze, format json) ${text}`, values)) as {
          rows: { 'QUERY PLAN': { Plan: Node }[] }[];
        };
        const rows = rowsExamined(explained.rows[0]?.['QUERY PLAN'][0]?.Plan as Node);
        checked++;
        if (rows > 2 * asked(values) + PAGE)
          wide.push(`${rows} rows read for ${asked(values)}: ${text.trim().slice(0, 160)}`);
      },
    });
    const lookups = () => [...new Set(wide.map((line) => line.replace(/^\d+ /, '')))].slice(0, 8);
    const { done } = await m.move(choice);
    expect(checked).toBeGreaterThan(50);
    expect(lookups()).toEqual([]);
    // Large enough to be counted: each table the move fills is asked for.
    expect(
      new Set(spy.statements.flatMap(({ text }) => /^analyze "(\w+)"/.exec(text)?.[1] ?? [])),
    ).toEqual(new Set(['import_item', 'issue', 'comment', 'external_ref']));

    const counts = done.report?.counts;
    expect([counts?.issue.create, counts?.comment.create, counts?.team.create]).toEqual([
      SIZE.issues,
      SIZE.comments,
      SIZE.teams,
    ]);
    const stored = await m.db.pool.query(
      `select status, count(*)::int as n from embedded_file where workspace_id = $1 group by status`,
      [m.w],
    );
    expect(stored.rows).toEqual([{ status: 'ready', n: SIZE.files + 1 }]);

    const written = async () => {
      const all = await writeFingerprint(m.orm);
      delete all.session;
      return all;
    };
    const before = await written();
    // The second run reads tables whose statistics are those of the first: its own rows are unknown to them.
    await m.move(choice).finally(() => spy.stop());
    expect(lookups()).toEqual([]);
    const after = await written();
    expect(Object.keys(after).filter((table) => after[table] !== before[table])).toEqual([]);
  }, 900_000);
});
