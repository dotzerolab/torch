import { ApiError } from '../api.ts';

const KNOWN = new Set([
  'forbidden',
  'not_found',
  'invalid_input',
  'invalid_reference',
  'rate_limited',
  'team_in_use',
]);

/** The catalog key of what to tell a person when a project call was refused or never arrived. */
export function projectErrorKey(failure: unknown): string {
  if (!(failure instanceof ApiError)) return 'projects.error.unknown';
  if (failure.code === 'network') return 'projects.error.network';
  if (failure.code === 'validation_error' || failure.status === 400)
    return 'projects.error.invalid_input';
  return KNOWN.has(failure.code) ? `projects.error.${failure.code}` : 'projects.error.unknown';
}
