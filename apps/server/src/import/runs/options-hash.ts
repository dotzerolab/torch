// What makes two runs "the same options": an import follows a dry run made with these. Whether an exposure is confirmed and
// which side wins a conflict are settled at the import itself, so they are not part of it; the order of a list is not either.
import { createHash } from 'node:crypto';
import type { ImportOptions } from '@torch/shared/import-access';

export function optionsHash(options: ImportOptions): string {
  const sorted = (list: readonly string[]) => [...list].sort();
  const overrides = Object.entries(options.emailOverrides).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const canonical = JSON.stringify([
    sorted(options.teamIds),
    sorted(options.privateTeamIds),
    overrides,
    options.workspaceDocumentsTeamId,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}
