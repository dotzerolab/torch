import { expect, type Request, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { bulkBar, selectFirst } from './helpers/bulk.ts';
import { restoreDemoIssuesNow, SEEDED_ISSUES } from './helpers/demo-layout.ts';
import {
  outboxRecords,
  persistedRowCount,
  storageNames,
  storedWriteCount,
  storedWriteKeys,
} from './helpers/device-store.ts';
import { issueTitle, renameIssue, revealIssue } from './helpers/issues.ts';
import { endSessionsOf, openSessionAs } from './helpers/session.ts';
import { signInAs } from './helpers/sign-in.ts';

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const ISSUE_WRITE = '**/api/w/*/issues/*';

// The bulk edit below makes every seeded issue Urgent, and counts how many it has to change. Each test starts from the
// issues `seedDev` made (what an earlier spec or a first try that timed out left behind would change that count) and
// leaves them as they were. A test that times out never reaches its own cleanup, but its `afterEach` still runs.
test.beforeEach(restoreDemoIssuesNow);
test.afterEach(restoreDemoIssuesNow);

/** Opens the demo workspace as its owner, waits until the device holds the issues, and lists every issue write sent. */
async function openOwner(browser: import('@playwright/test').Browser, baseURL: string | undefined) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  const keys: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() === 'PATCH' && /\/issues\//.test(request.url())) {
      keys.push(request.headers()['idempotency-key'] ?? '');
    }
  });
  await page.goto('/');
  await expect(page.getByTestId('issue-title-1')).toBeVisible();
  await expect
    .poll(() => persistedRowCount(page, workspaceId(), 'issues-'), { timeout: 10_000 })
    .toBeGreaterThanOrEqual(SEEDED_ISSUES);
  return { context, page, keys };
}

test('an offline edit survives a reload and replays on reconnect with the same Idempotency-Key', async ({
  browser,
  baseURL,
}) => {
  const { context, page, keys } = await openOwner(browser, baseURL);
  await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));

  const title = `Offline ${crypto.randomUUID().slice(0, 8)}`;
  await renameIssue(page, 7, title);
  await expect.poll(() => storedWriteCount(page, workspaceId())).toBe(1);
  await expect(page.getByTestId('offline-banner')).toContainText('1');
  await expect.poll(() => keys.length).toBeGreaterThan(0);
  const firstKey = keys[0];
  expect(firstKey).toBeTruthy();

  // The queue is in IndexedDB: a reload keeps it, and the new page keeps trying with the same key.
  await page.reload();
  await expect(page.getByTestId('offline-banner')).toContainText('1');
  await expect.poll(() => keys.length, { timeout: 10_000 }).toBeGreaterThan(1);
  expect(new Set(keys).size).toBe(1);

  await context.unroute(ISSUE_WRITE);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 15_000 });
  expect(keys.at(-1)).toBe(firstKey);
  await revealIssue(page, 7);
  await expect(issueTitle(page, 7)).toHaveText(title);

  // The server has it: a fresh device sees it too.
  const other = await browser.newContext({ baseURL });
  await openSessionAs(other, baseURL, 'owner');
  const fresh = await other.newPage();
  await fresh.goto('/');
  await revealIssue(fresh, 7);
  await expect(issueTitle(fresh, 7)).toHaveText(title);
  await other.close();
  await context.close();
});

test('a queued write the server refuses after a reload is dropped with a message', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openOwner(browser, baseURL);
  await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
  await renameIssue(page, 8, 'Will be refused');
  await expect.poll(() => storedWriteCount(page, workspaceId())).toBe(1);
  await expect(page.getByTestId('offline-banner')).toContainText('1');

  // The page that queued it is gone, so nobody waits on the write when it is finally answered.
  await page.reload();
  await expect(page.getByTestId('offline-banner')).toContainText('1');

  // Back online the server answers 403 (the person lost the team meanwhile): nothing is retried, the person is told.
  await context.unroute(ISSUE_WRITE);
  await context.route(ISSUE_WRITE, (route) =>
    route.fulfill({ status: 403, json: { error: 'forbidden', message: 'dev text' } }),
  );
  await expect(page.getByText(/A change was not saved/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);
  // Rows are windowed and a reload starts at the top: the row is scrolled to, not assumed to be on the page.
  await revealIssue(page, 8);
  await expect(issueTitle(page, 8)).toHaveText('ENG issue 8');
  await context.close();
});

test('two tabs edit offline, both reload, and every queued write reaches the server', async ({
  browser,
  baseURL,
}) => {
  const { context, page: a } = await openOwner(browser, baseURL);
  // The second tab of the same browser follows the first one; both queue their writes in the same IndexedDB.
  const b = await context.newPage();
  await b.goto('/');
  await expect(b.getByTestId('issue-title-1')).toBeVisible();
  await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));

  const titleA = `Tab A ${crypto.randomUUID().slice(0, 8)}`;
  const titleB = `Tab B ${crypto.randomUUID().slice(0, 8)}`;
  try {
    await renameIssue(a, 7, titleA);
    await expect.poll(() => storedWriteCount(a, workspaceId())).toBe(1);
    await expect(a.getByTestId('offline-banner')).toBeVisible();
    await renameIssue(b, 8, titleB);
    // Tab B's banner already shows tab A's write: the stored count says when B's own write is on the device too.
    await expect.poll(() => storedWriteCount(b, workspaceId())).toBe(2);
    await expect(b.getByTestId('offline-banner')).toBeVisible();

    // Both pages go away and come back: what each tab queued must have survived the other tab's saves.
    await Promise.all([a.reload(), b.reload()]);
    await expect(a.getByTestId('offline-banner')).toBeVisible();
    await expect(b.getByTestId('offline-banner')).toBeVisible();

    await context.unroute(ISSUE_WRITE);
    await expect(a.getByTestId('offline-banner')).toHaveCount(0, { timeout: 15_000 });
    await expect(b.getByTestId('offline-banner')).toHaveCount(0, { timeout: 15_000 });

    // The server has both writes: a fresh device sees them.
    const other = await browser.newContext({ baseURL });
    await openSessionAs(other, baseURL, 'owner');
    const fresh = await other.newPage();
    await fresh.goto('/');
    await revealIssue(fresh, 7);
    await expect(issueTitle(fresh, 7)).toHaveText(titleA, { timeout: 15_000 });
    await revealIssue(fresh, 8);
    await expect(issueTitle(fresh, 8)).toHaveText(titleB, { timeout: 15_000 });
    await other.close();
  } finally {
    // The other specs read the seeded titles of these issues.
    await context.unroute(ISSUE_WRITE).catch(() => {});
    for (const [issue, title] of [
      [7, 'ENG issue 7'],
      [8, 'ENG issue 8'],
    ] as const) {
      const answered = a.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' && response.url().includes('/issues/'),
      );
      await renameIssue(a, issue, title);
      await answered.catch(() => {});
    }
    await context.close();
  }
});

test('a write delivered twice with the same Idempotency-Key (a lost answer, and a second tab that sends it as well) is one change', async ({
  browser,
  baseURL,
}) => {
  const { context, page, keys } = await openOwner(browser, baseURL);
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByTestId('issue-title-1')).toBeVisible();

  type Sent = { url: string; key: string; body: string };
  let sent: Sent | undefined;
  let answered = 0;
  const title = `Twice ${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = new Date();
  // The server commits the first delivery, and the page never hears the answer: it sends the same write again later.
  await context.route(ISSUE_WRITE, async (route) => {
    const request = route.request();
    if (request.method() !== 'PATCH' || answered > 0) return route.continue();
    answered += 1;
    sent = {
      url: request.url(),
      key: request.headers()['idempotency-key'] ?? '',
      body: request.postData() ?? '',
    };
    await route.fetch();
    await route.abort('connectionfailed');
  });

  try {
    await renameIssue(page, 9, title);
    await expect.poll(() => sent?.key, { timeout: 10_000 }).toBeTruthy();
    const delivered = sent as Sent;

    // The second tab sends the very same write (what two tabs holding one queued write would do).
    const twin = await second.evaluate(async ({ url, key, body }) => {
      const answer = await fetch(url, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body,
      });
      return { status: answer.status, replayed: answer.headers.get('idempotent-replayed') };
    }, delivered);
    expect(twin).toEqual({ status: 200, replayed: 'true' });

    // The first page retries on its own: every delivery after the first is a replay.
    await expect.poll(() => keys.length, { timeout: 15_000 }).toBeGreaterThan(1);
    await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 15_000 });
    expect(new Set(keys).size).toBe(1);

    const db = createDb(process.env.DATABASE_URL as string);
    try {
      const rows = await db.pool.query<{ count: string }>(
        `select count(*) from issue_activity a
           join issue i on i.id = a.issue_id
           join team t on t.id = i.team_id
          where t.key = 'ENG' and i.number = 9 and a.created_at >= $1`,
        [startedAt],
      );
      expect(Number(rows.rows[0]?.count)).toBe(1);
    } finally {
      await db.close();
    }
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    const done = page.waitForResponse(
      (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
    );
    await renameIssue(page, 9, 'ENG issue 9');
    await done.catch(() => {});
    await context.close();
  }
});

/** How many of the 50 seeded issues of ENG have `priority` now (a change to a value an issue already has sends nothing). */
async function seededWithPriority(priority: number): Promise<number> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const rows = await db.pool.query<{ count: string }>(
      `select count(*) from issue i join team t on t.id = i.team_id join workspace w on w.id = i.workspace_id
        where w.slug = 'demo' and t.key = 'ENG' and i.number <= $1 and i.priority = $2`,
      [SEEDED_ISSUES, priority],
    );
    return Number(rows.rows[0]?.count);
  } finally {
    await db.close();
  }
}

test('a bulk edit of 50 issues made while the server is unreachable is on the device whole and in order, also after a reload', async ({
  browser,
  baseURL,
}) => {
  // Its waits add up to 45 s, more than the default 30 s that a slow machine can reach.
  test.setTimeout(60_000);
  const { context, page, keys } = await openOwner(browser, baseURL);
  try {
    // Urgent is `priority = 1`: the issues that already have it are not written again.
    const urgentAlready = await seededWithPriority(1);
    const writes = SEEDED_ISSUES - urgentAlready;
    expect(writes).toBeGreaterThan(20);
    await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
    // The real bulk path: fifty rows selected from the keyboard, one priority for all of them, one PATCH queued per issue.
    await selectFirst(page, SEEDED_ISSUES);
    await bulkBar(page).getByRole('button', { name: 'Priority', exact: true }).click();
    await page.getByRole('option', { name: 'Urgent' }).click();

    await expect
      .poll(() => storedWriteCount(page, workspaceId()), { timeout: 15_000 })
      .toBe(writes);
    const stored = await storedWriteKeys(page, workspaceId());
    expect(stored).toHaveLength(writes);
    expect(new Set(stored).size).toBe(writes);

    // A reload now finds every write on the device, in the order it was made.
    await page.reload();
    await expect(page.getByTestId('offline-banner')).toContainText(String(writes));
    expect(await storedWriteKeys(page, workspaceId())).toEqual(stored);

    // Back online they go out one after the other in that same order (the head is the only one tried while offline).
    await context.unroute(ISSUE_WRITE);
    await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 30_000 });
    expect([...new Set(keys)]).toEqual(stored);
    expect(await seededWithPriority(1)).toBe(SEEDED_ISSUES);
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    await context.close();
  }
});

// A session that ended while changes waited (the server answers 401): the changes stay on the device, and the person who
// signs in again sends them, once.
const SYNC = '**/api/sync/**';

/** The status of every answer to an issue write, in order. */
function issueWriteAnswers(page: import('@playwright/test').Page): number[] {
  const statuses: number[] = [];
  page.on('response', (response) => {
    if (response.request().method() === 'PATCH' && /\/issues\//.test(response.url())) {
      statuses.push(response.status());
    }
  });
  return statuses;
}

/** How many changes the activity of ENG-`number` records since `since` (a replayed write must add one, not two). */
async function activityRows(number: number, since: Date): Promise<number> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const rows = await db.pool.query<{ count: string }>(
      `select count(*) from issue_activity a
         join issue i on i.id = a.issue_id
         join team t on t.id = i.team_id
        where t.key = 'ENG' and i.number = $1 and a.created_at >= $2`,
      [number, since],
    );
    return Number(rows.rows[0]?.count);
  } finally {
    await db.close();
  }
}

test('an expired session keeps the offline edit: the banner asks for the sign-in, and the edit is sent once after it', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const { context, page, keys } = await openOwner(browser, baseURL);
  const answers = issueWriteAnswers(page);
  const startedAt = new Date();
  const title = `Expired ${crypto.randomUUID().slice(0, 8)}`;
  try {
    // The shapes are held back, so the page stays where it is and shows its banner; the redirect has its own test below.
    await context.route(SYNC, (route) => route.abort('connectionfailed'));
    await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
    await renameIssue(page, 7, title);
    await expect.poll(() => storedWriteCount(page, workspaceId())).toBe(1);
    await expect.poll(() => keys.length).toBeGreaterThan(0);
    const stored = await storedWriteKeys(page, workspaceId());
    expect(stored).toHaveLength(1);

    // The session ends on the server, then the connection is back: the next try is answered 401.
    await endSessionsOf('owner');
    await context.unroute(ISSUE_WRITE);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const banner = page.getByTestId('offline-banner');
    await expect(banner).toContainText('1 change waits for you to sign in', { timeout: 15_000 });
    await expect(page.getByTestId('offline-sign-in')).toHaveAttribute('href', '/login');
    expect(answers).toEqual([401]);

    // Nothing retries while the sign-in is awaited (the first step of the backoff alone is a second), and the write is
    // still on the device.
    const attempts = keys.length;
    await page.waitForTimeout(3500);
    expect(keys.length).toBe(attempts);
    expect(answers).toEqual([401]);
    expect(await storedWriteKeys(page, workspaceId())).toEqual(stored);

    // The link goes to the sign-in, the device still holds the write there, and the new session sends it.
    await context.unroute(SYNC);
    await page.getByTestId('offline-sign-in').click();
    await expect(page).toHaveURL(/\/login$/);
    expect(Object.values(await outboxRecords(page))).toContainEqual(stored);
    await signInAs(page, 'owner');
    // The new page reads the outbox from the device after it loads, and shows no banner before that either: wait for
    // the answer itself, then for the banner to be gone.
    await expect.poll(() => answers, { timeout: 20_000 }).toEqual([401, 200]);
    await expect(banner).toHaveCount(0, { timeout: 20_000 });
    expect(new Set(keys).size).toBe(1);
    await revealIssue(page, 7);
    await expect(issueTitle(page, 7)).toHaveText(title);
    expect(await activityRows(7, startedAt)).toBe(1);
    expect(Object.values(await outboxRecords(page)).flat()).toEqual([]);
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    await context.unroute(SYNC).catch(() => {});
    await context.close();
  }
});

test('the page sent to the sign-in by its shapes keeps the queued edit, and the edit is sent once after sign-in', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const { context, page, keys } = await openOwner(browser, baseURL);
  const answers = issueWriteAnswers(page);
  const startedAt = new Date();
  const title = `Redirected ${crypto.randomUUID().slice(0, 8)}`;
  try {
    await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
    await renameIssue(page, 8, title);
    await expect.poll(() => storedWriteCount(page, workspaceId())).toBe(1);
    const stored = await storedWriteKeys(page, workspaceId());
    expect(await persistedRowCount(page, workspaceId(), 'issues-')).toBeGreaterThanOrEqual(
      SEEDED_ISSUES,
    );

    // The session ends on the server: the next request of a shape is answered 401 and the page sends itself to /login
    // (`handleShapeError`), with the write still waiting.
    await endSessionsOf('owner');
    await expect(page).toHaveURL(/\/login$/, { timeout: 45_000 });

    // The redirect wiped nothing: the write is still on the device.
    expect(Object.values(await outboxRecords(page))).toContainEqual(stored);
    const names = await storageNames(page);
    expect(names.opfs.length).toBeGreaterThan(0);
    expect(answers).toEqual([]);

    // Back online and signed in again: the same write goes out, once, and the copy of the issues was kept.
    // (A session row stands in for the emailed link: a person may ask for only a few links per quarter hour.)
    await context.unroute(ISSUE_WRITE);
    await openSessionAs(context, baseURL, 'owner');
    await page.goto('/');
    await expect(page.getByTestId('workspace-name')).toBeVisible();
    // As above: the banner is absent until the outbox is read, so wait for the answer, not for the banner.
    await expect.poll(() => answers, { timeout: 20_000 }).toEqual([200]);
    await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 20_000 });
    expect(new Set(keys).size).toBe(1);
    await revealIssue(page, 8);
    await expect(issueTitle(page, 8)).toHaveText(title);
    expect(await activityRows(8, startedAt)).toBe(1);
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    await context.close();
  }
});

test('another person who signs in on the browser does not send the edit the expired session left', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const { context, page, keys } = await openOwner(browser, baseURL);
  const answers = issueWriteAnswers(page);
  const startedAt = new Date();
  try {
    await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
    await renameIssue(page, 9, `Left by the owner ${crypto.randomUUID().slice(0, 8)}`);
    await expect.poll(() => storedWriteCount(page, workspaceId())).toBe(1);
    const stored = await storedWriteKeys(page, workspaceId());
    await endSessionsOf('owner');
    await page.reload();
    await expect(page).toHaveURL(/\/login$/);
    expect(Object.values(await outboxRecords(page))).toContainEqual(stored);

    // An admin signs in on the same browser: the owner's queue is neither read nor sent (and the device is cleaned).
    await context.unroute(ISSUE_WRITE);
    const attempts = keys.length;
    await context.clearCookies();
    await openSessionAs(context, baseURL, 'admin');
    await page.goto('/');
    await expect(page.getByTestId('issue-title-1')).toBeVisible();
    await expect
      .poll(async () => Object.values(await outboxRecords(page)).flat(), { timeout: 10_000 })
      .not.toContain(stored[0]);
    await page.waitForTimeout(2500);
    expect(keys.length).toBe(attempts);
    expect(answers).toEqual([]);
    expect(await activityRows(9, startedAt)).toBe(0);
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    await context.close();
  }
});
