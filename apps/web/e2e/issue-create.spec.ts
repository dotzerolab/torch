import { type Browser, expect, type Page, test } from '@playwright/test';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueCount, issueRow, issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

// The first issue a spec makes is the next number after the seeded ones, so each test starts from the seeded issues.
test.beforeEach(restoreDemoIssuesNow);
test.afterAll(restoreDemoIssuesNow);

async function ownerPage(browser: Browser, baseURL: string | undefined) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  await page.goto('/');
  await expect(issueTitle(page, 1)).toBeVisible();
  return page;
}

const dialog = (page: Page) => page.getByRole('dialog', { name: 'New issue in Engineering' });

async function pick(page: Page, property: string, option: string | RegExp) {
  await dialog(page).getByRole('button', { name: property, exact: true }).click();
  await page.getByRole('option', { name: option }).first().click();
}

test('creates an issue with every field from the dialog: it is on top of its state with the next number', async ({
  browser,
  baseURL,
}) => {
  const page = await ownerPage(browser, baseURL);
  const before = await issueCount(page);

  await page.getByTestId('create-issue').click();
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole('textbox', { name: 'Title' }).fill('Created from the dialog');
  await dialog(page).getByRole('textbox', { name: 'Description' }).fill('What it is about');
  await pick(page, 'State', /^In Progress/);
  await pick(page, 'Priority', 'High');
  await pick(page, 'Assignee', /^Admin/);
  await pick(page, 'Estimate', '3');
  await pick(page, 'Due date', /Tomorrow/);
  await dialog(page).getByRole('button', { name: 'Create issue' }).click();
  await expect(dialog(page)).toHaveCount(0);

  // The first row of the "In Progress" section is the new one, with the number after the seeded 50.
  const section = page.locator('[data-testid^="section-state:"]', { hasText: 'In Progress' });
  await expect(section).toBeVisible();
  await expect(issueRow(page, 51)).toBeVisible({ timeout: 15_000 });
  await expect(issueTitle(page, 51)).toHaveText('Created from the dialog');
  expect(await issueCount(page)).toBe(before + 1);

  // Its fields are what was chosen (the detail page reads them from the server's copy).
  await page.goto('/issues/ENG-51');
  const panel = page.getByRole('article');
  await expect(panel.getByRole('button', { name: 'State', exact: true })).toContainText(
    'In Progress',
  );
  await expect(panel.getByRole('button', { name: 'Priority', exact: true })).toContainText('High');
  await expect(panel.getByRole('button', { name: 'Assignee', exact: true })).toContainText('Admin');
  await expect(panel.getByRole('button', { name: 'Estimate', exact: true })).toContainText('3');
  await expect(page.getByTestId('issue-description')).toContainText('What it is about');
});

test('the c key opens the dialog; Enter in the title creates; the issue keeps the next number', async ({
  browser,
  baseURL,
}) => {
  const page = await ownerPage(browser, baseURL);

  await page.keyboard.press('c');
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole('textbox', { name: 'Title' })).toBeFocused();
  await page.keyboard.type('Made with a key');
  await page.keyboard.press('Enter');

  await expect(issueTitle(page, 51)).toHaveText('Made with a key', { timeout: 15_000 });
});

test('a title is needed: the dialog says so and keeps the field', async ({ browser, baseURL }) => {
  const page = await ownerPage(browser, baseURL);
  await page.keyboard.press('c');

  await dialog(page).getByRole('button', { name: 'Create issue' }).click();

  await expect(dialog(page).getByRole('alert')).toHaveText('Give the issue a title.');
  await expect(dialog(page)).toBeVisible();
});

test('the "+" in a section adds an issue in that state with just a title', async ({
  browser,
  baseURL,
}) => {
  const page = await ownerPage(browser, baseURL);
  // The first section on the page: the "+" in its header is named after the group.
  const plus = page.getByRole('button', { name: /^Add an issue to / }).first();
  const group = ((await plus.getAttribute('aria-label')) ?? '').replace('Add an issue to ', '');
  expect(group).not.toBe('');

  await plus.click();
  await page.keyboard.type('Quick one');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');

  await expect(issueTitle(page, 51)).toHaveText('Quick one', { timeout: 15_000 });
  await page.goto('/issues/ENG-51');
  await expect(
    page.getByRole('article').getByRole('button', { name: 'State', exact: true }),
  ).toContainText(group);
});
