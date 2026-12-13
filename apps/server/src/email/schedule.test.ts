import { loadBrand } from '@torch/shared/brand';
import { emailOutbox } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { Orm } from '../db.ts';
import { releaseDue } from '../handoffs/release.ts';
import { at, clock, send } from '../handoffs/test-helpers.ts';
import { createMemoryMailer } from '../mail/mailer.ts';
import { consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { startEmailDispatcher } from './schedule.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[email/schedule.test] SKIPPED the database test: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const orm = {} as Orm;
const brand = loadBrand({});
const deps = { brand, appUrl: 'https://app.example.test' };
const none = { sent: 0, failed: 0, retried: 0 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the email dispatcher schedule', () => {
  it('runs on a timer without overlapping, and logs counts only', async () => {
    let running = 0;
    let peak = 0;
    let calls = 0;
    const lines: string[] = [];
    const stop = startEmailDispatcher(orm, createMemoryMailer(), {
      ...deps,
      everyMs: 2,
      log: (line) => lines.push(line),
      run: async () => {
        calls += 1;
        running += 1;
        peak = Math.max(peak, running);
        await sleep(25);
        running -= 1;
        return calls === 2 ? { sent: 3, failed: 1, retried: 2 } : none;
      },
    });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(4));
    } finally {
      stop();
    }
    expect(peak).toBe(1);
    expect(lines).toEqual(['email: 3 sent, 1 failed, 2 retried']);
  });

  it('a run that throws is logged by error name only and the next run proceeds', async () => {
    const lines: string[] = [];
    let calls = 0;
    const stop = startEmailDispatcher(orm, createMemoryMailer(), {
      ...deps,
      everyMs: 5,
      log: (line) => lines.push(line),
      run: async () => {
        calls += 1;
        if (calls === 1) throw new Error('select secret from private where x = 1');
        return none;
      },
    });
    try {
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    } finally {
      stop();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Error');
    expect(lines.join('\n')).not.toContain('secret');
  });

  it('stops cleanly: after stop() nothing runs again', async () => {
    let calls = 0;
    const stop = startEmailDispatcher(orm, createMemoryMailer(), {
      ...deps,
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

  it('without a mailer nothing runs, and it says once that the email is off', async () => {
    const lines: string[] = [];
    let calls = 0;
    const stop = startEmailDispatcher(orm, undefined, {
      ...deps,
      everyMs: 2,
      log: (line) => lines.push(line),
      run: async () => {
        calls += 1;
        return none;
      },
    });
    await sleep(40);
    stop();
    expect(calls).toBe(0);
    expect(lines).toEqual(['notification email is off: SMTP_URL is not set']);
  });
});

describe.skipIf(!databaseUrl)('the email dispatcher over a database', () => {
  const getDb = useSharedDatabase();

  it('without a mailer the rows stay pending, and with one they are sent', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await send({ db, f }, 'owner', ['member']);
    await releaseDue(db.orm, { now: clock(at(61)), workspaceId: f.workspaceId });
    await consumeWorkspace(db.orm, f.workspaceId, { log: () => {} });
    const rows = () =>
      db.orm.select().from(emailOutbox).where(eq(emailOutbox.workspaceId, f.workspaceId));
    expect(await rows()).toHaveLength(1);

    const off = startEmailDispatcher(db.orm, undefined, { ...deps, everyMs: 5, log: () => {} });
    await sleep(60);
    off();
    expect((await rows())[0]).toMatchObject({ status: 'pending', attempts: 0 });

    const mailer = createMemoryMailer();
    // Only this workspace's mail is looked at: the database is shared by the tests of this file.
    const on = startEmailDispatcher(db.orm, mailer, { ...deps, everyMs: 5, log: () => {} });
    try {
      await vi.waitFor(async () => expect((await rows())[0]?.status).toBe('sent'));
    } finally {
      on();
    }
    expect(mailer.sent.some((m) => m.to === f.members.member.email)).toBe(true);
  });
});
