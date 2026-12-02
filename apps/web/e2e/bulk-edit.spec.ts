import { type Browser, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

type Snapshot = { id: string; number: number; priority: number; assignee_id: string | null };

/** The seeded issues of ENG as they are now. */
async function readIssues(): Promise<Snapshot[]> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const found = await db.pool.query<Snapshot>(
      `select i.id, i.number, i.priority, i.assignee_id
         from issue i join team t on t.id = i.team_id join workspace w on w.id = i.workspace_id
        where w.slug = 'demo' and t.key = 'ENG' and i.number <= 50 order by i.number`,
    );
    return found.rows;
  } finally {
    await db.close();
  }
}

// Priority and assignee go back to what the seed gave every issue, after each test and before the first.
test.beforeAll(restoreDemoIssuesNow);
test.afterEach(restoreDemoIssuesNow);

async function ownerPage(browser: Browser, baseURL: string | undefined) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  await page.goto('/');
  await expect(issueTitle(page, 1)).toBeVisible();
  return { context, page };
}

const bar = (page: Page) => page.getByRole('toolbar', { name: 'Change the selected issues' });

/** Selects the first `count` rows from the keyboard: down, `x`, down, `x`, ... */
async function selectFirst(page: Page, count: number) {
  for (let step = 0; step < count; step += 1) {
    await page.keyboard.press('j');
    await page.keyboard.press('x');
  }
  await expect(bar(page)).toContainText(`${count} selected`);
}

/** The ids of the rows that are selected, in the order the page lists them. */
const selectedIds = (page: Page) =>
  page
    .locator('.issue-row[data-selected="true"]')
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.issueId as string));

test('five rows selected with x change priority and assignee together', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await selectFirst(page, 5);
  const ids = await selectedIds(page);
  expect(ids).toHaveLength(5);

  await bar(page).getByRole('button', { name: 'Priority', exact: true }).click();
  await page.getByRole('option', { name: 'Urgent' }).click();
  await expect(page.getByText('Changed 5 of 5')).toBeVisible({ timeout: 15_000 });
  await bar(page).getByRole('button', { name: 'Assignee', exact: true }).click();
  await page.getByRole('option', { name: /^Admin/ }).click();
  await expect(page.getByText('Changed 5 of 5')).toHaveCount(2, { timeout: 15_000 });

  const after = await readIssues();
  const changed = after.filter((row) => ids.includes(row.id));
  expect(changed).toHaveLength(5);
  for (const row of changed) {
    expect(row.priority).toBe(1);
    expect(row.assignee_id).not.toBeNull();
  }
  // The rows that were not selected kept what they had.
  for (const row of after.filter((candidate) => !ids.includes(candidate.id))) {
    expect(row.priority).toBe((row.number - 1) % 5);
  }
  await context.close();
});

test('a change the server refuses for some issues says how many it changed and can show the refused ones', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await selectFirst(page, 4);
  const ids = await selectedIds(page);
  const refused = ids.slice(0, 2);
  // The server turns down two of the four, as it would for issues of a team the person has lost in the meantime.
  for (const id of refused) {
    await context.route(`**/api/w/*/issues/${id}`, (route) =>
      route.request().method() === 'PATCH'
        ? route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({
              error: 'forbidden',
              message: 'You cannot do this in this team.',
            }),
          })
        : route.continue(),
    );
  }

  await bar(page).getByRole('button', { name: 'Priority', exact: true }).click();
  await page.getByRole('option', { name: 'Urgent' }).click();

  await expect(page.getByText('Changed 2 of 4')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Show refused' }).click();
  await expect(bar(page)).toContainText('2 selected');
  expect((await selectedIds(page)).sort()).toEqual([...refused].sort());
  await context.close();
});

test('Clear selection removes the bar', async ({ browser, baseURL }) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await selectFirst(page, 2);

  await bar(page).getByRole('button', { name: 'Clear selection' }).click();

  await expect(bar(page)).toHaveCount(0);
  await context.close();
});
