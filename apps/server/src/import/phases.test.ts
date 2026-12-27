import { IMPORT_PHASES } from '@torch/shared/import-access';
import { describe, expect, it } from 'vitest';
import { fetchPhase } from './linear/fetch.ts';
import { createImportPhases } from './phases.ts';
import { planPhase } from './plan.ts';
import { closePhase } from './write/close.ts';
import { writePhase } from './write/phase.ts';
import { publishPhase } from './write/publish.ts';

const limits = { maxFileBytes: 1_000, maxTotalBytes: 10_000 };

describe('createImportPhases', () => {
  const phases = createImportPhases({ limits });

  it('has one function for every step of a run', () => {
    expect(Object.keys(phases).sort()).toEqual([...IMPORT_PHASES].sort());
    for (const phase of IMPORT_PHASES) expect(typeof phases[phase]).toBe('function');
  });

  it('reads, plans, writes, publishes and closes with the real steps', () => {
    expect(phases.fetch).toBe(fetchPhase);
    expect(phases.plan).toBe(planPhase);
    expect(phases.write).toBe(writePhase);
    expect(phases.publish).toBe(publishPhase);
    expect(phases.close).toBe(closePhase);
  });

  it('a new set is made for the limits it is given', () => {
    expect(createImportPhases({ limits })).not.toBe(phases);
  });
});
