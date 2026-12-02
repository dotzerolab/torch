import { type Browser, expect, type Page, type Request, test } from '@playwright/test';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

test.beforeEach(restoreDemoIssuesNow);
test.afterAll(restoreDemoIssuesNow);

const ISSUES = '**/api/w/*/issues';
const isCreate = (request: Request) =>
  request.method() === 'POST' && /\/api\/w\/[^/]+\/issues$/.test(request.url());

async function openAs(
  browser: Browser,
  baseURL: string | undefined,
  role: 'owner' | 'member' | 'admin',
) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  const keys: string[] = [];
  page.on('request', (request) => {
    if (isCreate(request)) keys.push(request.headers()['idempotency-key'] ?? '');
  });
  await page.goto('/');
  await expect(issueTitle(page, 1)).toBeVisible();
  return { context, page, keys };
}

/** Creates an issue from the keyboard; the dialog closes at once, queued or not. */
async function create(page: Page, title: string) {
  await page.keyboard.press('c');
  await page.keyboard.type(title);
  await page.keyboard.press('Enter');
}

/** The rows that carry `title`: their identifier cell says what number the server gave, or "ENG-…" while it has none. */
const rowsTitled = (page: Page, title: string) =>
  page.locator('.issue-row', { has: page.getByText(title, { exact: true }) });
const identifierOf = (page: Page, title: string) =>
  rowsTitled(page, title).locator('.issue-row__id').first();

test('an issue made offline shows as waiting, survives a reload and is sent once with the same key', async ({
  browser,
  baseURL,
}) => {
  const { context, page, keys } = await openAs(browser, baseURL, 'owner');
  await context.route(ISSUES, (route) =>
    route.request().method() === 'POST' ? route.abort('connectionfailed') : route.continue(),
  );

  await create(page, 'Offline A');

  await expect(rowsTitled(page, 'Offline A')).toHaveCount(1);
  await expect(identifierOf(page, 'Offline A')).toHaveText('ENG-…');
  await expect(page.getByTestId('offline-banner')).toContainText('1');
  await expect.poll(() => keys.length).toBeGreaterThan(0);
  const firstKey = keys[0];

  // The queue is on the device: a reload keeps the row, and the page that opens goes on with the same key.
  await page.reload();
  await expect(rowsTitled(page, 'Offline A')).toHaveCount(1);
  await expect(identifierOf(page, 'Offline A')).toHaveText('ENG-…');
  await expect.poll(() => keys.length, { timeout: 15_000 }).toBeGreaterThan(1);

  await context.unroute(ISSUES);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 20_000 });
  expect(new Set(keys)).toEqual(new Set([firstKey]));
  await expect(identifierOf(page, 'Offline A')).toHaveText('ENG-51');
  await expect(rowsTitled(page, 'Offline A')).toHaveCount(1);
  await context.close();
});

test('a lost answer makes one issue: the server commits, the client sees a failure, the retry finds it', async ({
  browser,
  baseURL,
}) => {
  const { context, page, keys } = await openAs(browser, baseURL, 'owner');
  let lost = false;
  await context.route(ISSUES, async (route) => {
    if (route.request().method() !== 'POST' || lost) return route.continue();
    lost = true;
    // The request reaches the server and is committed; the answer never reaches the page.
    await route.fetch();
    await route.abort('connectionfailed');
  });

  await create(page, 'Lost answer');

  await expect.poll(() => keys.length, { timeout: 20_000 }).toBeGreaterThan(1);
  await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 20_000 });
  await expect(identifierOf(page, 'Lost answer')).toHaveText('ENG-51');
  await expect(rowsTitled(page, 'Lost answer')).toHaveCount(1);
  expect(new Set(keys).size).toBe(1);

  // A fresh device sees exactly one, with the same number.
  const other = await openAs(browser, baseURL, 'admin');
  await expect(rowsTitled(other.page, 'Lost answer')).toHaveCount(1);
  await expect(identifierOf(other.page, 'Lost answer')).toHaveText('ENG-51');
  await other.context.close();
  await context.close();
});

test('two browsers creating at the same time offline make two issues with two numbers, none shown before', async ({
  browser,
  baseURL,
}) => {
  const one = await openAs(browser, baseURL, 'owner');
  const two = await openAs(browser, baseURL, 'member');
  for (const { context } of [one, two]) {
    await context.route(ISSUES, (route) =>
      route.request().method() === 'POST' ? route.abort('connectionfailed') : route.continue(),
    );
  }

  await create(one.page, 'Browser one');
  await create(two.page, 'Browser two');
  await expect(identifierOf(one.page, 'Browser one')).toHaveText('ENG-…');
  await expect(identifierOf(two.page, 'Browser two')).toHaveText('ENG-…');

  await one.context.unroute(ISSUES);
  await two.context.unroute(ISSUES);
  await expect(one.page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 20_000 });
  await expect(two.page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 20_000 });

  // Each browser's waiting row became its own real row; the two numbers are 51 and 52, in either order.
  const numbers = new Set<string>();
  for (const [page, title] of [
    [one.page, 'Browser one'],
    [two.page, 'Browser two'],
  ] as const) {
    await expect(identifierOf(page, title)).toHaveText(/^ENG-5[12]$/, { timeout: 20_000 });
    numbers.add((await identifierOf(page, title).textContent()) ?? '');
    await expect(rowsTitled(page, title)).toHaveCount(1);
  }
  expect(numbers.size).toBe(2);
  // Each one sees the other's issue too.
  await expect(rowsTitled(one.page, 'Browser two')).toHaveCount(1, { timeout: 15_000 });
  await expect(rowsTitled(two.page, 'Browser one')).toHaveCount(1, { timeout: 15_000 });
  await one.context.close();
  await two.context.close();
});
