import { type Browser, expect, type Page, test } from '@playwright/test';
import { openSessionAs } from './helpers/session.ts';

async function ownerPage(
  browser: Browser,
  baseURL: string | undefined,
  viewport?: { width: number; height: number },
) {
  const context = await browser.newContext({ baseURL, ...(viewport ? { viewport } : {}) });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  await page.goto('/teams/ENG');
  await expect(page.getByTestId('issue-title-3')).toBeVisible();
  return { context, page };
}

const help = (page: Page) => page.getByRole('dialog', { name: 'Keyboard shortcuts' });
const columns = (page: Page) =>
  page
    .locator('.shortcut-help__groups')
    .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length);

test('? opens the grouped list on the team screen, with Cmd+K as the palette entry', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);

  await page.keyboard.press('?');

  await expect(help(page)).toBeVisible();
  for (const heading of ['General', 'Issues', 'Filter']) {
    await expect(help(page).getByRole('heading', { name: heading })).toBeVisible();
  }
  const entry = help(page).getByRole('listitem').filter({ hasText: 'Open the command palette' });
  await expect(entry).toBeVisible();
  await expect(entry.locator('kbd')).toHaveText([/^(Cmd|Ctrl)$/, 'K']);
  expect(await columns(page)).toBe(2);
  await context.close();
});

test('the filter narrows the list, and keys typed in it are text, not shortcuts', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await ownerPage(browser, baseURL);
  await page.keyboard.press('?');
  const field = help(page).getByRole('textbox', { name: 'Filter shortcuts' });

  await field.fill('');
  await page.keyboard.type('palette');

  await expect(field).toHaveValue('palette');
  await expect(help(page).getByRole('listitem')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(help(page)).toHaveCount(0);
  await context.close();
});

test('on a phone the list is one column, inside the screen', async ({ browser, baseURL }) => {
  const { context, page } = await ownerPage(browser, baseURL, { width: 390, height: 844 });

  await page.keyboard.press('?');

  await expect(help(page)).toBeVisible();
  expect(await columns(page)).toBe(1);
  const box = await help(page).boundingBox();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
  const widths = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    inner: window.innerWidth,
  }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.inner);
  await context.close();
});
