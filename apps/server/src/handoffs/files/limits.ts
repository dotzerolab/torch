// The size limits of handoff files, from the environment. Messages name variables only, never a value.
import {
  HANDOFF_ABSOLUTE_MAX_BYTES,
  HANDOFF_DEFAULT_MAX_FILE_BYTES,
  HANDOFF_DEFAULT_MAX_TOTAL_BYTES,
} from '@torch/shared/mutations/handoff-file';
import { StorageConfigError } from '../../files/config.ts';

export type HandoffLimits = {
  /** The largest single file, in bytes. */
  maxFileBytes: number;
  /** The most one person may keep staged, and the most one handoff may carry, in bytes. */
  maxTotalBytes: number;
};

function bytesFrom(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > HANDOFF_ABSOLUTE_MAX_BYTES) {
    throw new StorageConfigError(
      `${name} must be a whole number of bytes from 1 to ${HANDOFF_ABSOLUTE_MAX_BYTES}`,
    );
  }
  return value;
}

export function readHandoffLimits(env: Record<string, string | undefined>): HandoffLimits {
  const maxFileBytes = bytesFrom(env, 'HANDOFF_MAX_FILE_BYTES', HANDOFF_DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = bytesFrom(env, 'HANDOFF_MAX_TOTAL_BYTES', HANDOFF_DEFAULT_MAX_TOTAL_BYTES);
  if (maxFileBytes > maxTotalBytes) {
    throw new StorageConfigError(
      'HANDOFF_MAX_FILE_BYTES must not be larger than HANDOFF_MAX_TOTAL_BYTES',
    );
  }
  return { maxFileBytes, maxTotalBytes };
}
