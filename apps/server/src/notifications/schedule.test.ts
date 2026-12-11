import { notification } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { Orm } from '../db.ts';
import { releaseDue } from '../handoffs/release.ts';
import { at, clock, send } from '../handoffs/test-helpers.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { consumeAll } from './consume.ts';
import { startNotificationConsumer } from './schedule.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[notifications/schedule.test] SKIPPED the database test: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const orm = {} as Orm;
const none = { processed: 0, failed: [] };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the notification consumer schedule', () => {
  it('a run that throws is logged without the message and the next run proceeds', async () => {
    const lines: string[] = [];
    let calls = 0;
    const stop = startNotificationConsumer(orm, {
      everyMs: 5,
      log: (line) => lines.push(line),
      run: async () => {
        calls += 1;
        if (calls === 1) throw new Error('select secret from private where x = 1');
        return { processed: calls === 2 ? 3 : 0, failed: [] };
      },
    });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    } finally {
      stop();
    }
    const failure = lines.filter((line) => line.includes('failed'));
    expect(failure).toHaveLength(1);
    expect(failure[0]).toContain('Error');
    expect(lines.join('\n')).not.toContain('secret');
    expect(lines.some((line) => line.includes('3 events'))).toBe(true);
  });

  it('runs do not overlap', async () => {
    let running = 0;
    let peak = 0;
    let calls = 0;
    const stop = startNotificationConsumer(orm, {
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

  it('stop clears the timer', async () => {
    let calls = 0;
    const stop = startNotificationConsumer(orm, {
      everyMs: 5,
      log: () => {},
      run: async () => {
        calls += 1;
        return none;
      },
    });
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    stop();
    await sleep(20);
    const after = calls;
    await sleep(60);
    expect(calls).toBe(after);
  });

  it('a failed workspace is logged by name and code, never by its message', async () => {
    const lines: string[] = [];
    let calls = 0;
    const stop = startNotificationConsumer(orm, {
      everyMs: 5,
      log: (line) => lines.push(line),
      run: async () => {
        calls += 1;
        return calls === 1
          ? {
              processed: 0,
              failed: [{ workspaceId: 'w-1', name: 'DrizzleQueryError', code: '23505' }],
            }
          : none;
      },
    });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    } finally {
      stop();
    }
    expect(
      lines.filter((line) => line.includes('DrizzleQueryError') && line.includes('23505')),
    ).toHaveLength(1);
  });
});

describe.skipIf(!databaseUrl)('the consumer over several workspaces', () => {
  const getDb = useSharedDatabase();

  it('a workspace whose batch fails does not block another', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    for (const f of [a, b]) {
      const parties = { db, f };
      await send(parties, 'owner', ['member']);
      await releaseDue(db.orm, { now: clock(at(61)), workspaceId: f.workspaceId });
    }
    // The first batch that tries to move a cursor dies; the workspaces are served in id order, so one of the two fails.
    let killed = false;
    const spy = spyOnPool(db.pool, {
      before: async (text) => {
        if (!killed && /^update "notification_cursor"/i.test(text.trim())) {
          killed = true;
          throw new Error('killed');
        }
      },
    });
    let first: Awaited<ReturnType<typeof consumeAll>>;
    try {
      first = await consumeAll(db.orm, { log: () => {} });
    } finally {
      spy.stop();
    }
    const count = async (id: string) =>
      (await db.orm.select().from(notification).where(eq(notification.workspaceId, id))).length;
    expect(first.failed).toHaveLength(1);
    expect(first.failed[0]?.name).toBeTruthy();
    expect((await count(a.workspaceId)) + (await count(b.workspaceId))).toBe(1);

    // The next run serves the one that failed.
    const second = await consumeAll(db.orm, { log: () => {} });
    expect(second.failed).toEqual([]);
    expect(await count(a.workspaceId)).toBe(1);
    expect(await count(b.workspaceId)).toBe(1);
    expect((await consumeAll(db.orm)).processed).toBe(0);
  });
});
