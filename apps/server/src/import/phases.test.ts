import { IMPORT_PHASES } from '@torch/shared/import-access';
import { describe, expect, it } from 'vitest';
import { fetchPhase } from './linear/fetch.ts';
import type { PhaseContext } from './phase.ts';
import { createImportPhases, PhaseNotReady } from './phases.ts';
import { planPhase } from './plan.ts';

const limits = { maxFileBytes: 1_000, maxTotalBytes: 10_000 };

describe('createImportPhases', () => {
  const phases = createImportPhases({ limits });

  it('has one function for every step of a run', () => {
    expect(Object.keys(phases).sort()).toEqual([...IMPORT_PHASES].sort());
    for (const phase of IMPORT_PHASES) expect(typeof phases[phase]).toBe('function');
  });

  it('reads and plans with the real steps', () => {
    expect(phases.fetch).toBe(fetchPhase);
    expect(phases.plan).toBe(planPhase);
  });

  it('writes, publishes and closes are not part of this build yet: each says so and does nothing', async () => {
    for (const phase of ['write', 'publish', 'close'] as const) {
      await expect(phases[phase]({} as PhaseContext)).rejects.toBeInstanceOf(PhaseNotReady);
      await expect(phases[phase]({} as PhaseContext)).rejects.toMatchObject({ code: 'not_ready' });
    }
  });

  it('a new set is made for the limits it is given', () => {
    expect(createImportPhases({ limits })).not.toBe(phases);
  });
});
