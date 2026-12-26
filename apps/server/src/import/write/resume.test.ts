// A run that is stopped at any moment and started again ends in the database a run that was never stopped ends in. The
// stops are taken in a loop over every place a run can be stopped, not by hand: once inside each batch (the place is kept
// in the batch's own transaction, so a failure of the save takes the batch with it) and once after each commit.
import { describe, expect, it } from 'vitest';
import { contentDump, importWorld, type World } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import { createClosePhase } from './close.ts';
import { createWritePhase } from './phase.ts';
import { createPublishPhase } from './publish.ts';

const databaseUrl = process.env.DATABASE_URL;

class Fault extends Error {}

type Plan = { inSave?: number; afterCommit?: number };

/** The three steps, with counters of the places a run can be stopped. */
function steps(plan: Plan, seen: { saves: number; commits: number }) {
  const commit = () => {
    seen.commits++;
    if (plan.afterCommit === seen.commits) throw new Fault('after the commit');
  };
  const phases: [string, Phase][] = [
    ['write', createWritePhase({ afterBatch: commit })],
    ['publish', createPublishPhase({ afterTeam: commit })],
    ['close', createClosePhase({ afterStaging: commit })],
  ];
  return phases;
}

describe.skipIf(!databaseUrl)('resuming an import from any point (Postgres)', () => {
  const database = useSharedDatabase();

  /**
   * Runs write, publish and close the way the runner does: a phase that fails is started again from the position it
   * kept, until the three are done. Returns how many places it could have been stopped at.
   */
  async function through(world: World, runId: string, options: World['options'], plan: Plan) {
    const seen = { saves: 0, commits: 0 };
    const phases = steps(plan, seen);
    let stops = 0;
    for (let at = 0; at < phases.length; ) {
      const [, phase] = phases[at] as [string, Phase];
      const ctx: PhaseContext = await world.context({}, runId, options);
      const save = ctx.save;
      ctx.save = async (position, progress, tx) => {
        seen.saves++;
        if (plan.inSave === seen.saves) throw new Fault('inside the batch');
        await save(position, progress, tx);
      };
      try {
        await phase(ctx);
        at++;
      } catch (error) {
        if (!(error instanceof Fault)) throw error;
        stops++;
        // Whatever stops it, the next try is a new context on the run as it was kept.
        plan = { ...plan, inSave: plan.inSave === seen.saves ? undefined : plan.inSave };
      }
    }
    return { saves: seen.saves, commits: seen.commits, stops };
  }

  it('killing at every batch boundary and once inside each batch gives the same final database as one clean run', async () => {
    // The clean run says how many places there are.
    const clean = await importWorld(database());
    const cleanRun = await clean.confirmed();
    const counted = await through(clean, cleanRun.runId, cleanRun.options, {});
    const expected = await contentDump(clean);
    expect(counted.stops).toBe(0);
    expect(counted.commits).toBeGreaterThan(20);
    expect(Object.keys(expected).length).toBeGreaterThan(20);

    const compare = async (plan: Plan, label: string) => {
      const world = await importWorld(database());
      const run = await world.confirmed();
      const result = await through(world, run.runId, run.options, plan);
      expect(result.stops, label).toBe(1);
      const got = await contentDump(world);
      for (const table of Object.keys(expected)) {
        if (got[table] === expected[table]) continue;
        const a = new Set((expected[table] as string).split('\n'));
        const b = new Set((got[table] as string).split('\n'));
        const only = (x: Set<string>, y: Set<string>) =>
          [...x].filter((l) => !y.has(l)).slice(0, 3);
        throw new Error(
          `${label}: ${table} differs.\nonly in the clean run: ${JSON.stringify(only(a, b))}\nonly after the stop: ${JSON.stringify(only(b, a))}`,
        );
      }
      expect(Object.keys(got).sort(), label).toEqual(Object.keys(expected).sort());
    };

    for (let n = 1; n <= counted.commits; n++)
      await compare({ afterCommit: n }, `after commit ${n}`);
    for (let n = 1; n <= counted.saves; n++) await compare({ inSave: n }, `inside save ${n}`);
  }, 1_500_000);
});
