// The steps of a run, by name: what the runner calls for each phase a run is in.
import type { ImportPhase } from '@torch/shared/import-access';
import { createFilesPhase } from './files/phase.ts';
import { freeingTextLookups, textOfStaged } from './files/text-of.ts';
import { fetchPhase } from './linear/fetch.ts';
import type { Phase } from './phase.ts';
import { planPhase } from './plan.ts';
import { closePhase } from './write/close.ts';
import { writePhase } from './write/phase.ts';
import { publishPhase } from './write/publish.ts';

export type ImportPhasesOptions = {
  /** Largest file and most bytes in all, from `IMPORT_MAX_FILE_BYTES` and `IMPORT_MAX_TOTAL_BYTES`. */
  limits: { maxFileBytes: number; maxTotalBytes: number };
};

export function createImportPhases(options: ImportPhasesOptions): Record<ImportPhase, Phase> {
  return {
    fetch: fetchPhase,
    plan: planPhase,
    write: writePhase,
    publish: publishPhase,
    files: freeingTextLookups(createFilesPhase({ textOf: textOfStaged, limits: options.limits })),
    close: closePhase,
  };
}
