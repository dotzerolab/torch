import { expect, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { persistedRowCount } from './helpers/device-store.ts';
import { issueCount } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

// Electric answers `409 must-refetch` when it can no longer continue a shape from the offset a client holds (the shape
// was compacted or its definition changed). The page must keep showing what the device holds meanwhile, then end with
// exactly what the server says, and go on receiving changes live.
// The server's answer is held until the test has seen what the page shows from the device, however long a slow runner
// takes to get there (a fixed hold raced the page: it ended before a starved runner had drawn the first row).
const SHOWN_MS = 20_000;
const LIVE_MS = 3000;
// The seeded team holds 50 issues.
const SEEDED_ISSUES = 50;

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;

async function setTitle(number: number, title: string): Promise<void> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query(
      `update issue set title = $1
        where team_id = (select id from team where workspace_id = $2 and key = 'ENG') and number = $3`,
      [title, workspaceId(), number],
    );
  } finally {
    await db.close();
  }
}

test('a must-refetch answer: the device copy shows at once, the page ends with the server rows and stays live', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const first = await context.newPage();
  await first.goto('/teams/ENG');
  await expect.poll(() => issueCount(first)).toBe(SEEDED_ISSUES);
  // The first copy to the device is written in the background, one shape after another, and the next load starts from it
  // only once it is there: wait for the rows on the device, not for a quiet moment of the network (a slow runner is quiet
  // between two copies).
  await expect
    .poll(() => persistedRowCount(first, workspaceId(), 'issues-'), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(SEEDED_ISSUES);
  await first.close();

  const fresh = `Refetched ${crypto.randomUUID().slice(0, 8)}`;
  const later = `Live ${crypto.randomUUID().slice(0, 8)}`;
  try {
    // The server moves on while this device is away; its copy is stale.
    await setTitle(6, fresh);

    const page = await context.newPage();
    let answered = false;
    let release: () => void = () => {};
    const seen = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/sync\/w\/[^/]+\/teams\/[^/]+\/issues(\?|$)/, async (route) => {
      if (answered) return route.continue();
      answered = true;
      // A slow server: it answers only after the test has seen the device copy on the page.
      await seen;
      await route.fulfill({
        status: 409,
        headers: { 'electric-handle': 'x', 'content-type': 'application/json' },
        body: '[{"headers":{"control":"must-refetch"}}]',
      });
    });
    await page.goto('/teams/ENG');

    // From the device, with the server not having answered: the old title of issue 6 and the other rows.
    await expect(page.getByTestId('issue-title-6')).toHaveText('ENG issue 6', {
      timeout: SHOWN_MS,
    });
    await expect.poll(() => issueCount(page)).toBe(50);
    // The request is the one that is held (it has been made, and no answer has come).
    await expect.poll(() => answered).toBe(true);
    release();

    // The refetch ends with what the server holds: its title, the same 50 rows, none twice.
    await expect(page.getByTestId('issue-title-6')).toHaveText(fresh, { timeout: 10_000 });
    await expect.poll(() => issueCount(page)).toBe(50);
    await expect(page.getByTestId('issue-title-6')).toHaveCount(1);

    // Live again: a change made now arrives without a reload.
    await setTitle(8, later);
    await expect(page.getByTestId('issue-title-8')).toHaveText(later, { timeout: LIVE_MS });
    await page.close();
  } finally {
    await setTitle(6, 'ENG issue 6');
    await setTitle(8, 'ENG issue 8');
    await context.close();
  }
});
