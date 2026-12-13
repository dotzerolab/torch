import { describe, expect, it } from 'vitest';
import { type CycleLike, cycleName, cyclePhase, pickableCycles } from './cycles.ts';

const cycle = (id: string, number: number, extra: Partial<CycleLike> = {}): CycleLike => ({
  id,
  number,
  name: null,
  starts_at: `2027-01-${String(number).padStart(2, '0')}T00:00:00.000Z`,
  started_at: null,
  completed_at: null,
  ...extra,
});

describe('cycles on an issue', () => {
  it('a cycle is active once started, upcoming before, completed after', () => {
    expect(cyclePhase(cycle('a', 1))).toBe('upcoming');
    expect(cyclePhase(cycle('a', 1, { started_at: '2027-01-01T00:00:00Z' }))).toBe('active');
    expect(
      cyclePhase(
        cycle('a', 1, { started_at: '2027-01-01T00:00:00Z', completed_at: '2027-01-15T00:00:00Z' }),
      ),
    ).toBe('completed');
  });

  it('the picker lists the active cycle first, then the upcoming ones in order, never a completed one', () => {
    const list = [
      cycle('c3', 3),
      cycle('c1', 1, { started_at: '2027-01-01T00:00:00Z', completed_at: '2027-01-02T00:00:00Z' }),
      cycle('c2', 2, { started_at: '2027-01-02T00:00:00Z' }),
      cycle('c5', 5),
      cycle('c4', 4),
    ];
    expect(pickableCycles(list).map((c) => c.id)).toEqual(['c2', 'c3', 'c4', 'c5']);
  });

  it('a cycle is called by its name, or by its number when it has none', () => {
    const t = (key: string, vars?: Record<string, string>) => `${key}:${vars?.number ?? ''}`;
    expect(cycleName(cycle('a', 7), t)).toBe('cycle.name:7');
    expect(cycleName(cycle('a', 7, { name: 'Spring' }), t)).toBe('Spring');
  });
});
