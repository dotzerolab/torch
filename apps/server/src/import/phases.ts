// The steps of a run, by name: what the runner calls for each phase a run is in. Reading and planning are the real ones;
// writing, publishing and closing are added with the writing step and, until then, say they are not part of this build and do
// nothing, so a run that reaches them stops with a code instead of looking as if it had finished.
import type { ImportPhase } from '@torch/shared/import-access';
import { createFilesPhase } from './files/phase.ts';
import { freeingTextLookups, textOfStaged } from './files/text-of.ts';
import { fetchPhase } from './linear/fetch.ts';
import type { Phase } from './phase.ts';
import { planPhase } from './plan.ts';

/** A step that is not part of this build. The run ends as failed with this code; nothing is retried. */
export class PhaseNotReady extends Error {
  readonly code: 'not_ready';
  constructor() {
    super('not_ready');
    this.code = 'not_ready';
  }
}
Object.defineProperty(PhaseNotReady.prototype, 'name', { value: 'PhaseNotReady' });

const notReady: Phase = async () => {
  throw new PhaseNotReady();
};

export type ImportPhasesOptions = {
  /** Largest file and most bytes in all, from `IMPORT_MAX_FILE_BYTES` and `IMPORT_MAX_TOTAL_BYTES`. */
  limits: { maxFileBytes: number; maxTotalBytes: number };
};

export function createImportPhases(options: ImportPhasesOptions): Record<ImportPhase, Phase> {
  return {
    fetch: fetchPhase,
    plan: planPhase,
    write: notReady,
    publish: notReady,
    files: freeingTextLookups(createFilesPhase({ textOf: textOfStaged, limits: options.limits })),
    close: notReady,
  };
}
