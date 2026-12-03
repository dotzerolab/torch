// What the issue screens look like to a test: rows are windowed, a title is text until it is renamed, and the keyboard
// opens the property pickers. One place for the test ids, so a change of markup is one change here.
import { expect, type Locator, type Page } from '@playwright/test';

/** The row of issue number `n` (only rows in the window are on the page). */
export const issueRow = (page: Page, n: number | string): Locator => page.getByTestId(`issue-${n}`);

/** The title of issue number `n`, as text. */
export const issueTitle = (page: Page, n: number | string): Locator =>
  page.getByTestId(`issue-title-${n}`);

/** The field that edits the title of issue `n` while it is being renamed. */
export const issueTitleInput = (page: Page, n: number | string): Locator =>
  page.getByTestId(`issue-title-input-${n}`);

/**
 * Scrolls the list until the row of issue `n` is on the page (rows are windowed: only those near the viewport exist).
 * Steps down from the top, a page at a time.
 */
export async function revealIssue(page: Page, n: number | string): Promise<void> {
  const title = issueTitle(page, n);
  if ((await title.count()) > 0) return;
  const list = page.locator('.issue-list');
  await list.evaluate((element) => element.scrollTo({ top: 0 }));
  for (let step = 0; step < 60; step += 1) {
    if ((await title.count()) > 0) return;
    await list.evaluate((element) => element.scrollBy({ top: element.clientHeight * 0.7 }));
    await page.waitForTimeout(30);
  }
  await expect(title).toBeVisible();
}

/**
 * Opens the rename field of an issue from the keyboard: focus its row, press F2 (the key way of the double-click). A
 * double-click is not a safe way to start a rename in a test, because its first click is also a click on the row: it
 * selects it and opens the peek, and both change the page under the second click. The bulk bar appears below the list
 * and takes the room of the rows at its bottom edge, the peek is a panel over the right 30 rem of the list, and the
 * virtualized list moves its rows when it scrolls; Playwright scrolls a row into view by the least it takes (the bottom
 * edge) and retries a click that met something else with another alignment. Whether the second click then still reaches
 * the title depends on a few milliseconds, and when it does not no rename starts and the field never appears.
 * `dblclickTitle` is for the one spec that checks the pointer way, on the first row of the list.
 */
export async function openRename(page: Page, n: number | string): Promise<Locator> {
  await revealIssue(page, n);
  await issueRow(page, n).focus();
  await page.keyboard.press('F2');
  const input = issueTitleInput(page, n);
  await expect(input).toBeFocused();
  return input;
}

/**
 * Double-clicks the text of the title of an issue at the top of the list, the pointer way to start a rename. At the left
 * edge of the cell, not at its centre (where Playwright clicks by default): the cell is as wide as the row's free space
 * and the peek, which the first click opens, covers its right part. Only for a row that is on screen without scrolling.
 */
export async function dblclickTitle(page: Page, n: number | string): Promise<void> {
  await issueTitle(page, n).dblclick({ position: { x: 6, y: 6 } });
}

/** Opens the rename field of an issue and types a title in it, without saving. */
export async function startRename(page: Page, n: number | string, title: string): Promise<Locator> {
  const input = await openRename(page, n);
  await input.fill(title);
  return input;
}

/** Renames an issue: open the field from the keyboard, type, Enter. */
export async function renameIssue(page: Page, n: number | string, title: string): Promise<void> {
  const input = await startRename(page, n, title);
  await input.press('Enter');
}

/** Focuses the row of an issue and presses the key that opens a picker, then chooses an option by its name. */
export async function choose(
  page: Page,
  n: number | string,
  key: 's' | 'p' | 'a' | 'l' | 'd',
  option: string | RegExp,
): Promise<void> {
  await revealIssue(page, n);
  await issueRow(page, n).focus();
  await page.keyboard.press(key);
  await page.getByRole('option', { name: option }).first().click();
}

/** Sets the state of an issue from the keyboard: focus its row, `s`, the state's name. */
export async function setState(page: Page, n: number | string, name: string): Promise<void> {
  await choose(page, n, 's', new RegExp(`^${name}`));
}

/** The titles of the rows that are on the page, top to bottom. */
export async function visibleTitles(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="issue-title-"]:not(input)').allTextContents();
}

/** The titles in the order given are the first rows on the page, top to bottom. */
export async function expectOrder(page: Page, titles: string[]): Promise<void> {
  await expect
    .poll(async () => (await visibleTitles(page)).slice(0, titles.length))
    .toEqual(titles);
}

/** How many issues the list holds (rows are windowed, so counting the rows on the page is not it). */
export async function issueCount(page: Page): Promise<number> {
  const count = await page.locator('[data-issue-count]').first().getAttribute('data-issue-count');
  return Number(count ?? 0);
}
