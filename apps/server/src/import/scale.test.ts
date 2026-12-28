// A workspace of some size moved through the routes, twice: everything arrives, and the second run writes nothing. No
// time budget here (CI's machines say nothing about the owner's): `pnpm import:perf` measures the size of a real move.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bigTeamIds, bigWorld, SMALL } from '../test/linear/big.ts';
import { type Move, startMove } from '../test/linear/move.ts';
import { writeFingerprint } from '../test/linear/write-run.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)(`a move of ${SMALL.issues} issues (Postgres)`, () => {
  const database = useSharedDatabase();
  let m: Move;

  beforeAll(async () => {
    m = await startMove(database(), bigWorld(SMALL), { still: true });
  });
  afterAll(async () => {
    await m.stop();
  });

  it('brings all of them, their comments and their files, and a second run writes nothing', async () => {
    const choice = m.options(bigTeamIds(SMALL));
    const { done } = await m.move(choice);
    const counts = done.report?.counts;
    expect([counts?.issue.create, counts?.comment.create, counts?.team.create]).toEqual([
      SMALL.issues,
      SMALL.comments,
      SMALL.teams,
    ]);
    const stored = await m.db.pool.query(
      `select status, count(*)::int as n from embedded_file where workspace_id = $1 group by status`,
      [m.w],
    );
    expect(stored.rows).toEqual([{ status: 'ready', n: SMALL.files + 1 }]);

    const written = async () => {
      const all = await writeFingerprint(m.orm);
      delete all.session;
      return all;
    };
    const before = await written();
    await m.move(choice);
    const after = await written();
    expect(Object.keys(after).filter((table) => after[table] !== before[table])).toEqual([]);
  }, 900_000);
});
