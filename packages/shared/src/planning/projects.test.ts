import { describe, expect, it } from 'vitest';
import {
  initiativeCreateInput,
  milestoneCreateInput,
  milestoneOrderInput,
  projectCreateInput,
  projectUpdateEditInput,
  projectUpdateInput,
  projectUpdatePostInput,
} from './projects.ts';

const team = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

describe('projectCreateInput', () => {
  it('takes a name and a team, trims the name and lower-cases ids', () => {
    const parsed = projectCreateInput.parse({ name: '  Launch  ', teamIds: [team.toUpperCase()] });
    expect(parsed).toEqual({ name: 'Launch', teamIds: [team] });
  });

  it.each<[unknown, string]>([
    [{ name: 'x', teamIds: [] }, 'no team'],
    [{ name: '', teamIds: [team] }, 'empty name'],
    [{ name: 'x'.repeat(121), teamIds: [team] }, 'name over 120'],
    [{ name: 'x', teamIds: [team, team] }, 'a team twice'],
    [{ name: 'x', teamIds: [team], status: 'done' }, 'unknown status'],
    [{ name: 'x', teamIds: [team], colour: 'red' }, 'unknown field'],
    [{ name: 'x', teamIds: [team], startDate: '2026-02-30' }, 'a day that does not exist'],
    [{ name: 'x', teamIds: [team], summary: 'x'.repeat(256) }, 'summary over 255'],
    [
      { name: 'x', teamIds: [team], startDate: '2026-06-02', targetDate: '2026-06-01' },
      'target before start',
    ],
  ])('refuses %j (%s)', (input) => {
    expect(projectCreateInput.safeParse(input).success).toBe(false);
  });

  it('accepts a target on the start day and nulls', () => {
    expect(
      projectCreateInput.safeParse({
        name: 'x',
        teamIds: [team, other],
        startDate: '2026-06-01',
        targetDate: '2026-06-01',
        leadId: null,
        icon: null,
      }).success,
    ).toBe(true);
  });
});

describe('projectUpdateInput', () => {
  it('needs at least one field and refuses teams and members', () => {
    expect(projectUpdateInput.safeParse({}).success).toBe(false);
    expect(projectUpdateInput.safeParse({ teamIds: [team] }).success).toBe(false);
    expect(projectUpdateInput.safeParse({ targetDate: null }).success).toBe(true);
  });
});

describe('milestones, updates and initiatives', () => {
  it('milestone names are 1-120 characters', () => {
    expect(milestoneCreateInput.safeParse({ name: '' }).success).toBe(false);
    expect(milestoneCreateInput.safeParse({ name: 'x'.repeat(121) }).success).toBe(false);
    expect(milestoneCreateInput.safeParse({ name: 'x'.repeat(120) }).success).toBe(true);
  });

  it('an order lists each id once', () => {
    expect(milestoneOrderInput.safeParse({ milestoneIds: [team, team] }).success).toBe(false);
    expect(milestoneOrderInput.safeParse({ milestoneIds: [team, other] }).success).toBe(true);
  });

  it('an update body is at most 20000 characters and its health is one of three', () => {
    expect(projectUpdatePostInput.safeParse({ health: 'on_track', body: '' }).success).toBe(true);
    expect(
      projectUpdatePostInput.safeParse({ health: 'on_track', body: 'x'.repeat(20_001) }).success,
    ).toBe(false);
    expect(projectUpdatePostInput.safeParse({ health: 'fine', body: '' }).success).toBe(false);
    expect(projectUpdateEditInput.safeParse({}).success).toBe(false);
  });

  it('an initiative needs a name', () => {
    expect(initiativeCreateInput.safeParse({ name: 'Goal' }).success).toBe(true);
    expect(initiativeCreateInput.safeParse({ name: ' ' }).success).toBe(false);
  });
});
