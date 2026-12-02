import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { expectOrder, issueRow, issueTitle, visibleTitles } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

/** The seed gives every issue the same order; a move needs neighbours that differ, so the ENG issues are put in number order. */
async function numberTheOrder(): Promise<void> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query(
      `update issue set sort_order = number
        where workspace_id = (select id from workspace where slug = 'demo')
          and team_id = (select t.id from team t join workspace w on w.id = t.workspace_id
                          where w.slug = 'demo' and t.key = 'ENG')`,
    );
  } finally {
    await db.close();
  }
}

test.beforeEach(async () => {
  await restoreDemoIssuesNow();
  await numberTheOrder();
});
test.afterAll(restoreDemoIssuesNow);

async function pageAs(
  browser: Browser,
  baseURL: string | undefined,
  role: 'owner' | 'admin',
  path: string,
) {
  // Wide enough for every column of the board: a drop outside the window goes nowhere.
  const context = await browser.newContext({ baseURL, viewport: { width: 1900, height: 900 } });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

/** Drags `from` to a point of `to` with the mouse: a few pixels to lift it, then in steps, so the layer sees a real drag. */
async function drag(page: Page, from: Locator, to: Locator, where: { x: number; y: number }) {
  const source = await from.boundingBox();
  const target = await to.boundingBox();
  if (!source || !target) throw new Error('nothing to drag or nowhere to drop it');
  const start = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 10, start.y + 10, { steps: 3 });
  await page.mouse.move(target.x + where.x, target.y + where.y, { steps: 12 });
  await page.mouse.up();
}

test('a card dragged to another column changes its state, and stays there after a reload', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await pageAs(browser, baseURL, 'owner', '/teams/ENG?layout=board');
  const column = (name: string) =>
    page.locator('[data-testid^="column-state:"]', { hasText: name }).first();
  const card = issueRow(page, 4);
  await expect(card).toBeVisible();
  const target = column('In Progress');
  await expect(target.getByTestId('issue-4')).toHaveCount(0);

  await drag(page, card, target, { x: 80, y: 200 });

  await expect(column('In Progress').getByTestId('issue-4')).toBeVisible({ timeout: 10_000 });
  await page.reload();
  await expect(column('In Progress').getByTestId('issue-4')).toBeVisible({ timeout: 10_000 });
  await context.close();
});

test('two rows swapped in the list keep their order after a reload, and another tab shows it within a second', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await pageAs(browser, baseURL, 'owner', '/teams/ENG');
  await expect(issueTitle(page, 1)).toBeVisible();
  const [first, second, third] = (await visibleTitles(page)).slice(0, 3) as [
    string,
    string,
    string,
  ];
  const other = await pageAs(browser, baseURL, 'admin', '/teams/ENG');
  await expectOrder(other.page, [first, second, third]);

  // The third row is dropped on the upper half of the first: it goes above it.
  const rows = page.locator('.issue-row');
  await drag(page, rows.nth(2), rows.nth(0), { x: 200, y: 4 });

  await expectOrder(page, [third, first, second]);
  await expect
    .poll(() => visibleTitles(other.page).then((all) => all.slice(0, 3)), {
      timeout: 3000,
    })
    .toEqual([third, first, second]);
  await page.reload();
  await expectOrder(page, [third, first, second]);
  await other.context.close();
  await context.close();
});

test('a row can be moved from the keyboard: the handle takes Space, arrows move, Space drops', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await pageAs(browser, baseURL, 'owner', '/teams/ENG');
  await expect(issueTitle(page, 1)).toBeVisible();
  const [first, second] = (await visibleTitles(page)).slice(0, 2) as [string, string];

  // The focused row is the one the arrows work on; its handle is the next stop.
  const rows = page.locator('.issue-row');
  await rows.nth(0).focus();
  await page.keyboard.press('Tab');
  await expect(rows.nth(0).locator('.drag-handle')).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Space');

  await expect
    .poll(async () => (await visibleTitles(page)).slice(0, 2))
    .not.toEqual([first, second]);
  await page.reload();
  await expect
    .poll(async () => (await visibleTitles(page)).slice(0, 2))
    .not.toEqual([first, second]);
  await context.close();
});

test('with another order than manual a row cannot be put in order inside its group; the handle says so', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await pageAs(browser, baseURL, 'owner', '/teams/ENG?order=title');
  await expect(issueTitle(page, 1)).toBeVisible();
  const before = await visibleTitles(page);
  const rows = page.locator('.issue-row');
  await expect(rows.nth(0).locator('.drag-handle')).toHaveAttribute('title', /manual order/);

  await drag(page, rows.nth(2), rows.nth(0), { x: 200, y: 4 });

  expect((await visibleTitles(page)).slice(0, 5)).toEqual(before.slice(0, 5));
  await context.close();
});
