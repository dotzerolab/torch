// Which side wins a field when both tools were used between two runs. Pure, and the promise of the whole import: a
// value somebody typed here is never overwritten without a line in the report.
//
// For each field the last run kept a fingerprint of what the source said (the base). With that, what the source says
// now and what is here now, every case has one answer:
//
//   source = base:    here = base  -> same;     here is something else -> keep what is here
//   source != base:   here = source -> rebase (only the fingerprint moves);
//                     here = base   -> take the source;
//                     anything else -> conflict: what is here stays, and the conflict is listed again at every run
//
// A set (labels, subscribers, members, projects) is merged, never overwritten: here + added there - removed there.
import { createHash } from 'node:crypto';
import type { Mapped } from './map/types.ts';

/** The JSON of a value with the keys of every object in order, so the same value is always the same text. */
function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) {
    // A moment is its ISO text: the mapped side writes text, a row read from the database holds a Date.
    if (Number.isNaN(value.getTime())) throw new TypeError('fingerprint: an invalid Date');
    return JSON.stringify(value.toISOString());
  }
  switch (typeof value) {
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('fingerprint: a number that is not finite');
      return JSON.stringify(value + 0);
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new TypeError(`fingerprint: a ${typeof value} is not plain data`);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('fingerprint: only plain objects, arrays and dates are data');
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/** SHA-256 of the canonical JSON, the first 22 characters of its base64url form (132 bits). */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('base64url').slice(0, 22);
}

export type FieldDecision = 'same' | 'keep' | 'take' | 'rebase' | 'conflict';

export function decideField(base: string | undefined, source: string, here: string): FieldDecision {
  if (source === base) return here === base ? 'same' : 'keep';
  if (here === source) return 'rebase';
  if (here === base) return 'take';
  return 'conflict';
}

const sorted = (values: readonly string[]): string[] => [...new Set(values)].sort();

export function mergeSet(
  base: readonly string[],
  source: readonly string[],
  here: readonly string[],
): { add: string[]; remove: string[] } {
  const was = new Set(base);
  const there = new Set(source);
  const now = new Set(here);
  // Added there (not in the base) and not here yet. What was in the base and is gone from here stays gone.
  const add = [...there].filter((v) => !was.has(v) && !now.has(v));
  // Removed there (in the base, not in the source) and still here. What was never imported is not taken away.
  const remove = [...was].filter((v) => !there.has(v) && now.has(v));
  return { add: sorted(add), remove: sorted(remove) };
}

type Done = Extract<Mapped, { fields: unknown }>;
export type Base = Record<string, string | string[]>;
export type HereRow = { fields: Record<string, unknown>; sets: Record<string, string[]> };
export type Conflict = { field: string; source: unknown; here: unknown };
export type Policy = { conflicts: 'keep_local' | 'take_source' };
export type Decision = {
  op: 'create' | 'update' | 'rebase' | 'same' | 'gone';
  /** Fields to write. */
  set: Record<string, unknown>;
  /** Members to add to and remove from each set. */
  sets: Record<string, { add: string[]; remove: string[] }>;
  nextBase: Base;
  conflicts: Conflict[];
};

/** Fields whose conflicts are not worth a line: the order of things on a board, and the time of the last edit. */
const UNLISTED = new Set(['sortOrder', 'updatedAt']);

/** What the source says now, as the base a run stores: a fingerprint per field, the sorted ids of each set. */
export function baseOf(mapped: Pick<Done, 'fields' | 'sets'>): Base {
  const base: Base = {};
  for (const [field, value] of Object.entries(mapped.fields)) base[field] = fingerprint(value);
  for (const [name, ids] of Object.entries(mapped.sets)) base[name] = sorted(ids);
  return base;
}

export function decideObject(
  mapped: Pick<Done, 'fields' | 'sets'>,
  here: HereRow | null,
  base: Base | null,
  policy: Policy,
): Decision {
  if (here === null && base !== null) {
    // A reference of an earlier run, and no row: somebody deleted it here. It stays deleted, whatever the policy.
    return { op: 'gone', set: {}, sets: {}, nextBase: base, conflicts: [] };
  }
  if (here === null) {
    return {
      op: 'create',
      set: { ...mapped.fields },
      sets: Object.fromEntries(
        Object.entries(mapped.sets).map(([k, ids]) => [k, { add: sorted(ids), remove: [] }]),
      ),
      nextBase: baseOf(mapped),
      conflicts: [],
    };
  }
  const set: Record<string, unknown> = {};
  const sets: Decision['sets'] = {};
  const nextBase: Base = { ...(base ?? {}) };
  const conflicts: Conflict[] = [];

  for (const [field, value] of Object.entries(mapped.fields)) {
    const source = fingerprint(value);
    const was = base?.[field];
    const now = fingerprint(here.fields[field]);
    switch (decideField(typeof was === 'string' ? was : undefined, source, now)) {
      case 'same':
      case 'keep':
        break;
      case 'rebase':
        nextBase[field] = source;
        break;
      case 'take':
        set[field] = value;
        nextBase[field] = source;
        break;
      case 'conflict':
        if (!UNLISTED.has(field))
          conflicts.push({ field, source: value, here: here.fields[field] });
        if (policy.conflicts === 'take_source') {
          set[field] = value;
          nextBase[field] = source;
        }
        // Under keep_local the base stays as it was: the conflict is found again at the next run.
        break;
    }
  }

  for (const [name, ids] of Object.entries(mapped.sets)) {
    const was = base?.[name];
    const merged = mergeSet(Array.isArray(was) ? was : [], ids, here.sets[name] ?? []);
    sets[name] = merged;
    nextBase[name] = sorted(ids);
  }

  const changesSets = Object.values(sets).some((s) => s.add.length > 0 || s.remove.length > 0);
  const changesBase =
    JSON.stringify(canonicalBase(nextBase)) !== JSON.stringify(canonicalBase(base ?? {}));
  const op: Decision['op'] =
    Object.keys(set).length > 0 || changesSets ? 'update' : changesBase ? 'rebase' : 'same';
  return { op, set, sets, nextBase, conflicts };
}

const canonicalBase = (base: Base): [string, string | string[]][] =>
  Object.entries(base).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
