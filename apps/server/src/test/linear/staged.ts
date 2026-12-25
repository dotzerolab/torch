// The invented small world as the staging table holds it: the reading step runs against the stand-in once, and the
// objects are read back in the order they arrived. Tests of the mapping and of the planning step start from here.
import { importItem } from '@torch/shared/db/schema';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../db.ts';
import { fetchPhase } from '../../import/linear/fetch.ts';
import type { StagedItem } from '../../import/linear/queries.ts';
import { smallWorld } from './fixtures.ts';
import { startTestRun, type TestRun } from './phase-context.ts';
import { startFakeLinear } from './server.ts';

export type Staged = {
  run: TestRun;
  /** The hosts the stand-in serves files from (the real source has one constant host). */
  fileHosts: string[];
  items: StagedItem[];
  organization: { id: string; name: string; urlKey: string; previousUrlKeys: string[] };
};

/** Reads the whole small world into a fresh run of `db` and returns what was staged. */
export async function stageSmallWorld(
  db: Db,
  options: Parameters<typeof startTestRun>[2] = {},
): Promise<Staged> {
  const fake = await startFakeLinear(smallWorld());
  try {
    const run = await startTestRun(db, fake, options);
    await fetchPhase(await run.context());
    const rows = await db.orm
      .select()
      .from(importItem)
      .where(eq(importItem.runId, run.runId))
      .orderBy(asc(importItem.seq));
    return {
      run,
      fileHosts: [...fake.http.fileHosts],
      organization: fake.world.organization,
      items: rows.map((row) => ({
        kind: row.kind,
        externalId: row.externalId,
        teamExternalId: row.teamExternalId,
        parentExternalId: row.parentExternalId,
        payload: row.payload,
      })),
    };
  } finally {
    await fake.stop();
  }
}
