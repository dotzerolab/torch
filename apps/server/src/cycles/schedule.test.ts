import { team } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { Orm } from '../db.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { freshTeam } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { startCycleSchedule } from './schedule.ts';
import type { TickCounts } from './tick.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn(
    '[cycles/schedule.test] SKIPPED the database test: DATABASE_URL is not set (see .env.example).',
  );
}

const orm = {} as Orm;
const none: TickCounts = { teams: 0, started: 0, closed: 0, created: 0, rolledOver: 0, days: 0 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the cycle schedule', () => {
  it('a failing run does not stop the timer, and is logged by name and SQLSTATE only', async () => {
    const lines: string[] = [];
    let calls = 0;
    const stop = startCycleSchedule(orm, {
      everyMs: 5,
      log: (line) => lines.push(line),
      run: async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('select secret from private where x = 1'), {
            name: 'DrizzleQueryError',
            cause: Object.assign(new Error('boom'), { code: '57014' }),
          });
        }
        return { ...none, teams: calls === 2 ? 2 : 0, closed: calls === 2 ? 1 : 0 };
      },
    });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    } finally {
      stop();
    }
    const failure = lines.filter((line) => line.includes('failed'));
    expect(failure).toHaveLength(1);
    expect(failure[0]).toContain('DrizzleQueryError');
    expect(failure[0]).toContain('57014');
    expect(lines.join('\n')).not.toContain('secret');
    // A run that did something says how much; one that did nothing says nothing.
    expect(lines.filter((line) => line.includes('closed 1'))).toHaveLength(1);
    expect(lines.filter((line) => !line.includes('failed'))).toHaveLength(1);
  });

  it('runs do not overlap', async () => {
    let running = 0;
    let peak = 0;
    let calls = 0;
    const stop = startCycleSchedule(orm, {
      everyMs: 2,
      log: () => {},
      run: async () => {
        calls += 1;
        running += 1;
        peak = Math.max(peak, running);
        await sleep(30);
        running -= 1;
        return none;
      },
    });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    } finally {
      stop();
    }
    expect(peak).toBe(1);
  });

  it("the timer is unref'd (the process can exit) and stop clears it", async () => {
    const real = globalThis.setInterval;
    const handles: NodeJS.Timeout[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      ...args: Parameters<typeof real>
    ) => {
      const handle = real(...args);
      handles.push(handle);
      return handle;
    }) as typeof setInterval);
    let calls = 0;
    const stop = startCycleSchedule(orm, {
      everyMs: 5,
      log: () => {},
      run: async () => {
        calls += 1;
        return none;
      },
    });
    try {
      expect(handles).toHaveLength(1);
      expect(handles[0]?.hasRef()).toBe(false);
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    } finally {
      stop();
      spy.mockRestore();
    }
    await sleep(20);
    const after = calls;
    await sleep(60);
    expect(calls).toBe(after);
  });

  it('runs once at once and then every minute by default', () => {
    const real = globalThis.setInterval;
    const periods: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      handler: () => void,
      ms?: number,
    ) => {
      periods.push(ms);
      return real(handler, 1_000_000);
    }) as typeof setInterval);
    let calls = 0;
    const stop = startCycleSchedule(orm, {
      log: () => {},
      run: async () => {
        calls += 1;
        return none;
      },
    });
    stop();
    spy.mockRestore();
    expect(periods).toEqual([60_000]);
    expect(calls).toBe(1);
  });
});

describe.skipIf(!databaseUrl)('the cycle schedule on a database', () => {
  const getDb = useSharedDatabase();

  it('log lines contain no team name and no id, only counts', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await freshTeam(db, f, 'SECRET');
    await db.orm
      .update(team)
      .set({ name: 'Confidential Launch Squad', cyclesEnabled: true, cycleWeeks: 1 })
      .where(eq(team.id, made.team.id));
    const lines: string[] = [];
    const stop = startCycleSchedule(db.orm, {
      everyMs: 1_000_000,
      now: () => new Date('2027-04-07T10:00:00Z'),
      log: (line) => lines.push(line),
    });
    try {
      await vi.waitFor(() => expect(lines.length).toBeGreaterThanOrEqual(1));
    } finally {
      stop();
    }
    const text = lines.join('\n');
    expect(text).toMatch(/created \d+/);
    expect(text).not.toContain('Confidential');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain(made.team.id);
    expect(text).not.toContain(f.workspaceId);
  });
});
