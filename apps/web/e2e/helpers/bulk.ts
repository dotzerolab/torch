import { expect, type Page } from '@playwright/test';

/** The bar that appears while rows are selected. */
export const bulkBar = (page: Page) =>
  page.getByRole('toolbar', { name: 'Change the selected issues' });

/** Selects the first `count` rows from the keyboard: down, `x`, down, `x`, ... */
export async function selectFirst(page: Page, count: number) {
  for (let step = 0; step < count; step += 1) {
    await page.keyboard.press('j');
    await page.keyboard.press('x');
  }
  await expect(bulkBar(page)).toContainText(`${count} selected`);
}

/** The ids of the rows that are selected, in the order the page lists them. */
export const selectedIds = (page: Page) =>
  page
    .locator('.issue-row[data-selected="true"]')
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.issueId as string));
