// A run and a connection as the routes show them: only the fields the screen needs, never the sealed key, the holder of the
// lease or anything else the runner keeps in the row.
import type { ImportConnectionRow, ImportRunRow } from '@torch/shared/db/schema';
import {
  IMPORT_RUN_ERROR_CODES,
  type ImportConnectionView,
  type ImportOptions,
  type ImportProgress,
  type ImportRunErrorCode,
  type ImportRunView,
} from '@torch/shared/import-access';

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** The progress of a run with every field present; whatever else the row keeps in it is left out. */
export function progressOf(raw: Record<string, unknown>): ImportProgress {
  const files = (raw.files ?? {}) as Record<string, unknown>;
  return {
    done: num(raw.done),
    total: typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : null,
    files: {
      ready: num(files.ready),
      pending: num(files.pending),
      failed: num(files.failed),
      bytes: num(files.bytes),
    },
    waitingUntil: typeof raw.waitingUntil === 'string' ? raw.waitingUntil : null,
  };
}

export function runView(row: ImportRunRow, memberId: string): ImportRunView {
  const errorCode = (IMPORT_RUN_ERROR_CODES as readonly string[]).includes(row.errorCode ?? '')
    ? (row.errorCode as ImportRunErrorCode)
    : null;
  const raw = row.progress as Record<string, unknown>;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    phase: row.phase,
    errorCode,
    retry:
      row.status === 'paused' && errorCode === 'retry' && row.leaseUntil
        ? { attempt: Math.max(1, num(raw.retries)), at: row.leaseUntil.toISOString() }
        : null,
    dryRunId: row.dryRunId,
    options: row.options as ImportOptions,
    progress: progressOf(raw),
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    mine: row.startedBy === memberId,
  };
}

export function connectionView(
  row: ImportConnectionRow,
  memberId: string,
  now: Date,
  typerActive = true,
): ImportConnectionView {
  return {
    id: row.id,
    orgName: row.orgName,
    orgUrlKeys: row.orgUrlKeys,
    keyOwnerName: row.keyOwnerName,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    keyPresent:
      typerActive && row.keyCiphertext !== null && row.expiresAt.getTime() > now.getTime(),
    mine: row.createdBy === memberId,
  };
}
