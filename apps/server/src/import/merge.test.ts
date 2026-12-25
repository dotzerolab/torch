import { describe, expect, it } from 'vitest';
import type { Mapped } from './map/types.ts';
import {
  baseOf,
  decideField,
  decideObject,
  type FieldDecision,
  fingerprint,
  mergeSet,
} from './merge.ts';

describe('fingerprint', () => {
  it('is 22 characters of url-safe text, the same for the same value whatever the order of keys', () => {
    const a = fingerprint({ b: 1, a: [1, 2, { y: null, x: 'é' }] });
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(fingerprint({ a: [1, 2, { x: 'é', y: null }], b: 1 })).toBe(a);
  });
  it('differs for different values, and tells null, "null", 0 and "" apart', () => {
    const all = [null, 'null', 0, '', false, [], {}, [null], { a: null }, 1, '1', [1], { a: 1 }];
    expect(new Set(all.map(fingerprint)).size).toBe(all.length);
  });
  it('ignores what a text cannot say: undefined keys, and -0', () => {
    expect(fingerprint({ a: 1, b: undefined })).toBe(fingerprint({ a: 1 }));
    expect(fingerprint(-0)).toBe(fingerprint(0));
  });
});

describe('fingerprint of what a row holds', () => {
  it('a Date is its ISO text, so a row read from the database equals the mapped value', () => {
    const iso = '2025-03-06T09:00:00.000Z';
    expect(fingerprint(new Date(iso))).toBe(fingerprint(iso));
    expect(fingerprint({ at: new Date(iso) })).toBe(fingerprint({ at: iso }));
    expect(fingerprint(new Date('2025-03-06T09:00:01.000Z'))).not.toBe(fingerprint(new Date(iso)));
    expect(fingerprint([new Date(iso)])).toBe(fingerprint([iso]));
  });
  it('anything that is not plain data is refused, so a change of representation cannot go unnoticed', () => {
    for (const value of [
      new Map(),
      new Set(),
      10n,
      () => 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date('nope'),
      new (class X {})(),
      Symbol('s'),
    ]) {
      expect(() => fingerprint(value), String(value)).toThrow();
    }
    expect(() => fingerprint({ nested: [{ bad: new Set() }] })).toThrow();
  });
  it('plain data still works: null, undefined as null, strings, finite numbers, booleans, arrays, plain objects', () => {
    expect(() => fingerprint({ a: [1, 'b', true, null, undefined, { c: 2.5 }] })).not.toThrow();
    expect(fingerprint(undefined)).toBe(fingerprint(null));
  });
});

describe('decideField: the whole table', () => {
  // source = base: here = base is "same", anything else here is kept. source != base: here = source is "rebase" (only
  // the fingerprint moves), here = base is "take", anything else is a conflict. No base at all counts as differing.
  const oracle = (base: string | undefined, source: string, here: string): FieldDecision => {
    if (source === base) return here === base ? 'same' : 'keep';
    if (here === source) return 'rebase';
    if (here === base) return 'take';
    return 'conflict';
  };
  it('matches the table for every combination', () => {
    const values = ['a', 'b', 'c'];
    for (const base of [undefined, ...values])
      for (const source of values)
        for (const here of values) {
          expect(decideField(base, source, here), `${base} ${source} ${here}`).toBe(
            oracle(base, source, here),
          );
        }
  });
  it('spells out the six rows', () => {
    expect(decideField('a', 'a', 'a')).toBe('same');
    expect(decideField('a', 'a', 'b')).toBe('keep');
    expect(decideField('a', 'b', 'b')).toBe('rebase');
    expect(decideField('a', 'b', 'a')).toBe('take');
    expect(decideField('a', 'b', 'c')).toBe('conflict');
    expect(decideField(undefined, 'b', 'c')).toBe('conflict');
  });
});

describe('mergeSet', () => {
  it('here + added there - removed there', () => {
    expect(mergeSet(['a', 'b'], ['a', 'b', 'c'], ['a', 'b'])).toEqual({ add: ['c'], remove: [] });
    expect(mergeSet(['a', 'b'], ['a'], ['a', 'b'])).toEqual({ add: [], remove: ['b'] });
  });
  it('removed here, still there: stays removed', () => {
    expect(mergeSet(['a', 'b'], ['a', 'b'], ['a'])).toEqual({ add: [], remove: [] });
  });
  it('added here, not there: stays', () => {
    expect(mergeSet(['a'], ['a'], ['a', 'z'])).toEqual({ add: [], remove: [] });
  });
  it('added there and here: nothing to do; removed there and here: nothing to do', () => {
    expect(mergeSet(['a'], ['a', 'c'], ['a', 'c'])).toEqual({ add: [], remove: [] });
    expect(mergeSet(['a', 'b'], ['a'], ['a'])).toEqual({ add: [], remove: [] });
  });
  it('with no base nothing is removed: what was never imported cannot be taken away', () => {
    expect(mergeSet([], ['a', 'b'], ['b', 'z'])).toEqual({ add: ['a'], remove: [] });
  });
  it('is sorted and has no repeats', () => {
    expect(mergeSet(['x'], ['c', 'b', 'c', 'a'], ['x', 'x'])).toEqual({
      add: ['a', 'b', 'c'],
      remove: ['x'],
    });
  });
});

const mapped = (
  fields: Record<string, unknown>,
  sets: Record<string, string[]> = {},
): Extract<Mapped, { fields: unknown }> => ({
  kind: 'issue',
  id: 'id-1',
  externalId: 'ext-1',
  teamExternalId: null,
  url: null,
  fields,
  sets,
  files: [],
  notes: [],
});
const here = (fields: Record<string, unknown>, sets: Record<string, string[]> = {}) => ({
  fields,
  sets,
});
const KEEP = { conflicts: 'keep_local' as const };
const TAKE = { conflicts: 'take_source' as const };

describe('decideObject', () => {
  it('creates what is not here, with the whole base', () => {
    const m = mapped(
      { title: 'T', state: { stateId: 's', completedAt: null } },
      { labels: ['b', 'a'] },
    );
    const d = decideObject(m, null, null, KEEP);
    expect(d.op).toBe('create');
    expect(d.set).toEqual(m.fields);
    expect(d.sets).toEqual({ labels: { add: ['a', 'b'], remove: [] } });
    expect(d.nextBase).toEqual(baseOf(m));
    expect(d.conflicts).toEqual([]);
  });

  it('a reference with a base and no row is deleted here: nothing to write, under both policies', () => {
    const m = mapped({ title: 'two' }, { labels: ['a'] });
    const base = baseOf(mapped({ title: 'one' }, { labels: ['a'] }));
    for (const policy of [KEEP, TAKE]) {
      expect(decideObject(m, null, base, policy)).toMatchObject({
        op: 'gone',
        set: {},
        sets: {},
        conflicts: [],
        nextBase: base,
      });
    }
  });

  it('changed only there: take it; changed only here: keep it; both to the same: only the base moves', () => {
    const base = baseOf(mapped({ title: 'one', priority: 1, estimate: 2 }));
    const m = mapped({ title: 'two', priority: 1, estimate: 3 });
    const d = decideObject(m, here({ title: 'one', priority: 4, estimate: 3 }), base, KEEP);
    expect(d.set).toEqual({ title: 'two' });
    expect(d.nextBase).toEqual({
      title: fingerprint('two'),
      priority: base.priority,
      estimate: fingerprint(3),
    });
    expect(d.conflicts).toEqual([]);
    expect(d.op).toBe('update');
  });

  it('a field that moves as one is one field: a conflict on any part is one conflict on the whole', () => {
    const was = { stateId: 's1', completedAt: null };
    const base = baseOf(mapped({ state: was }));
    // There: state s2, completed. Here: state s3. Both changed: one conflict, nothing taken.
    const d = decideObject(
      mapped({ state: { stateId: 's2', completedAt: '2025-01-01T00:00:00.000Z' } }),
      here({ state: { stateId: 's3', completedAt: null } }),
      base,
      KEEP,
    );
    expect(d.set).toEqual({});
    expect(d.conflicts).toEqual([
      {
        field: 'state',
        source: { stateId: 's2', completedAt: '2025-01-01T00:00:00.000Z' },
        here: { stateId: 's3', completedAt: null },
      },
    ]);
    expect(d.nextBase.state).toBe(base.state);
  });

  it('a conflict under keep_local keeps what is here and the base as it was; take_source takes the source', () => {
    const base = baseOf(mapped({ title: 'one' }));
    const m = mapped({ title: 'two' });
    const kept = decideObject(m, here({ title: 'three' }), base, KEEP);
    expect(kept).toMatchObject({ op: 'same', set: {}, nextBase: base });
    expect(kept.conflicts).toEqual([{ field: 'title', source: 'two', here: 'three' }]);
    const taken = decideObject(m, here({ title: 'three' }), base, TAKE);
    expect(taken.op).toBe('update');
    expect(taken.set).toEqual({ title: 'two' });
    expect(taken.nextBase.title).toBe(fingerprint('two'));
    expect(taken.conflicts).toHaveLength(1);
  });

  it('sort order and last-edit time conflicts are not listed', () => {
    const base = baseOf(mapped({ sortOrder: 1, updatedAt: 'a' }));
    const d = decideObject(
      mapped({ sortOrder: 2, updatedAt: 'b' }),
      here({ sortOrder: 3, updatedAt: 'c' }),
      base,
      KEEP,
    );
    expect(d).toMatchObject({ op: 'same', set: {}, conflicts: [] });
  });

  it('sets are merged, never overwritten: removed here stays removed, added there is added', () => {
    const base = baseOf(mapped({}, { labels: ['a', 'b'] }));
    const d = decideObject(
      mapped({}, { labels: ['a', 'b', 'c'] }),
      here({}, { labels: ['a', 'z'] }),
      base,
      KEEP,
    );
    expect(d.sets).toEqual({ labels: { add: ['c'], remove: [] } });
    expect(d.nextBase.labels).toEqual(['a', 'b', 'c']);
    expect(d.op).toBe('update');
    expect(d.conflicts).toEqual([]);
  });

  it('an object nobody changed is the same, and a change of fingerprint alone is a rebase', () => {
    const m = mapped({ title: 'one' }, { labels: ['a'] });
    expect(decideObject(m, here({ title: 'one' }, { labels: ['a'] }), baseOf(m), KEEP).op).toBe(
      'same',
    );
    const old = baseOf(mapped({ title: 'zero' }, { labels: ['a'] }));
    expect(decideObject(m, here({ title: 'one' }, { labels: ['a'] }), old, KEEP)).toMatchObject({
      op: 'rebase',
      set: {},
    });
  });

  it('what is here without a base is not overwritten: a difference is a conflict', () => {
    const d = decideObject(mapped({ title: 'two' }), here({ title: 'three' }), null, KEEP);
    expect(d.conflicts).toHaveLength(1);
    expect(d.set).toEqual({});
  });

  it('take_source twice in a row: the second is same', () => {
    const m = mapped({ title: 'two', n: 1 }, { labels: ['a', 'c'] });
    const base = baseOf(mapped({ title: 'one', n: 1 }, { labels: ['a', 'b'] }));
    const start = here({ title: 'three', n: 1 }, { labels: ['a', 'b', 'x'] });
    const first = decideObject(m, start, base, TAKE);
    const after = applyDecision(start, first);
    const second = decideObject(m, after.here, after.base, TAKE);
    expect(second).toMatchObject({ op: 'same', set: {}, conflicts: [] });
    expect(second.sets.labels).toEqual({ add: [], remove: [] });
  });

  it('keep_local twice in a row: the same conflicts, no change', () => {
    const m = mapped({ title: 'two' });
    const base = baseOf(mapped({ title: 'one' }));
    const start = here({ title: 'three' });
    const first = decideObject(m, start, base, KEEP);
    const after = applyDecision(start, first);
    const second = decideObject(m, after.here, after.base, KEEP);
    expect(second.conflicts).toEqual(first.conflicts);
    expect(after.here).toEqual(start);
    expect(second.set).toEqual({});
  });
});

// ---------------------------------------------------------------- the promise: no lost edit

type World = {
  source: Record<string, unknown>;
  here: Record<string, unknown>;
  base: Record<string, string | string[]>;
};
type Decision = ReturnType<typeof decideObject>;

function applyDecision(
  start: { fields: Record<string, unknown>; sets: Record<string, string[]> },
  d: Decision,
): {
  here: { fields: Record<string, unknown>; sets: Record<string, string[]> };
  base: Record<string, string | string[]>;
} {
  const fields = { ...start.fields, ...d.set };
  const sets: Record<string, string[]> = { ...start.sets };
  for (const [key, { add, remove }] of Object.entries(d.sets)) {
    sets[key] = [...new Set([...(sets[key] ?? []), ...add])]
      .filter((v) => !remove.includes(v))
      .sort();
  }
  return { here: { fields, sets }, base: d.nextBase };
}

/** A small generator with a seed, so a failing history can be replayed. */
function random(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x1_0000_0000;
  };
}

describe('the promise: under keep_local no value typed here ever disappears without a conflict in the report', () => {
  const FIELDS = ['title', 'priority', 'state'];
  const VALUES = ['a', 'b', 'c', 'd'];
  const MEMBERS = ['m1', 'm2', 'm3', 'm4', 'm5'];

  it('holds over random histories of edits here, edits there and imports, in any order', () => {
    for (let seed = 1; seed <= 600; seed++) {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const sourceSet = new Set<string>();
      const hereSet = new Set<string>();
      let source: Record<string, unknown> = Object.fromEntries(FIELDS.map((f) => [f, 'a']));
      let state = {
        fields: { ...source } as Record<string, unknown>,
        sets: { members: [] as string[] },
      };
      // The first import brings everything over.
      const first = decideObject(mapped(source, { members: [] }), null, null, KEEP);
      let base = first.nextBase;
      const log: string[] = [];
      for (let step = 0; step < 14; step++) {
        const action = pick(['here', 'there', 'import', 'import']);
        if (action === 'here') {
          const field = pick(FIELDS);
          state = { ...state, fields: { ...state.fields, [field]: pick(VALUES) } };
          const member = pick(MEMBERS);
          if (next() < 0.5) {
            if (hereSet.has(member)) hereSet.delete(member);
            else hereSet.add(member);
            state = { ...state, sets: { members: [...hereSet].sort() } };
          }
          log.push(`here ${field}`);
        } else if (action === 'there') {
          const field = pick(FIELDS);
          source = { ...source, [field]: pick(VALUES) };
          const member = pick(MEMBERS);
          if (next() < 0.5) {
            if (sourceSet.has(member)) sourceSet.delete(member);
            else sourceSet.add(member);
          }
          log.push(`there ${field}`);
        } else {
          const before = {
            fields: { ...state.fields },
            sets: { members: [...state.sets.members] },
          };
          const baseBefore = base;
          const d = decideObject(
            mapped(source, { members: [...sourceSet].sort() }),
            before,
            base,
            KEEP,
          );
          const after = applyDecision(before, d);
          for (const field of FIELDS) {
            const typedHere = fingerprint(before.fields[field]) !== baseBefore[field];
            if (typedHere) {
              // What was typed here is still here...
              expect(after.here.fields[field], `seed ${seed} ${log.join(',')} field ${field}`).toBe(
                before.fields[field],
              );
              // ...and if the source says something else, the report says so.
              const theirs = source[field];
              const changedThere = fingerprint(theirs) !== baseBefore[field];
              if (changedThere && theirs !== before.fields[field]) {
                expect(
                  d.conflicts.map((c) => c.field),
                  `seed ${seed} ${log.join(',')} field ${field}`,
                ).toContain(field);
              }
            }
          }
          // Sets: added here stays; removed here stays removed.
          const baseMembers = (baseBefore.members as string[]) ?? [];
          for (const m of before.sets.members) {
            if (!baseMembers.includes(m))
              expect(after.here.sets.members ?? [], `seed ${seed} added ${m}`).toContain(m);
          }
          for (const m of baseMembers) {
            if (!before.sets.members.includes(m))
              expect(after.here.sets.members ?? [], `seed ${seed} removed ${m}`).not.toContain(m);
          }
          state = {
            fields: after.here.fields,
            sets: { members: after.here.sets.members ?? before.sets.members },
          };
          hereSet.clear();
          for (const m of state.sets.members) hereSet.add(m);
          base = after.base;
          // An import again with nothing edited changes nothing and lists the same conflicts.
          const again = decideObject(
            mapped(source, { members: [...sourceSet].sort() }),
            state,
            base,
            KEEP,
          );
          expect(again.set, `seed ${seed} second import`).toEqual({});
          expect(again.conflicts, `seed ${seed} conflicts`).toEqual(
            d.conflicts.filter((c) => c.field !== 'sortOrder'),
          );
          expect(again.sets.members, `seed ${seed} sets`).toEqual({ add: [], remove: [] });
          log.push('import');
        }
      }
    }
  });
});

export type { World };
