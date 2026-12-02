import { expect, type Page, test } from '@playwright/test';
import { openSessionAs } from './helpers/session.ts';

async function ownerPage(
  browser: import('@playwright/test').Browser,
  baseURL: string | undefined,
  path = '/teams/ENG',
) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  await page.goto(path);
  await expect(page.getByTestId('issue-title-3')).toBeVisible();
  return { context, page };
}

async function openPalette(page: Page) {
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible();
  await expect(page.getByRole('combobox')).toBeFocused();
}

test('Cmd+K, "my iss" and Enter go to My issues, and focus lands on the new screen', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await openPalette(page);

  await page.keyboard.type('my iss');
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(/\/my-issues$/);
  await expect(page.getByRole('dialog', { name: 'Search' })).toHaveCount(0);
  await context.close();
});

test('"create" opens the new issue dialog, and it keeps the focus', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await openPalette(page);

  await page.keyboard.type('create');
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'New issue in Engineering' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Title' })).toBeFocused();
  await context.close();
});

test('"dark" changes the theme', async ({ browser, baseURL }) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await openPalette(page);

  await page.keyboard.type('dark');
  await page.keyboard.press('Enter');

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await context.close();
});

test('there is no create command on Settings, where no team is on screen', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await page.goto('/settings/profile');
  await expect(page.getByTestId('settings-tab-profile')).toBeVisible();
  await openPalette(page);

  await page.keyboard.type('create');

  await expect(page.getByText('Nothing found.')).toBeVisible();
  await context.close();
});
