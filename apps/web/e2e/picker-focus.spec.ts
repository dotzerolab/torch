import { expect, test } from '@playwright/test';
import { issueCount } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

declare global {
  interface Window {
    __slowZeroTimers: boolean;
  }
}

// A popover gives the focus back to its trigger a tick after it closed (a zero timer). On a busy page that tick can run
// after the person already focused a row and opened its picker: the focus then leaves the picker, which closes. The
// zero timers are held back here for as long as it takes to make that order certain.
const HELD_MS = 500;

test('a picker opened right after the display menu closed stays open', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  await context.addInitScript((heldMs) => {
    window.__slowZeroTimers = false;
    const original = window.setTimeout.bind(window);
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
      original(
        handler,
        window.__slowZeroTimers && !delay ? heldMs : delay,
        ...args,
      )) as typeof window.setTimeout;
  }, HELD_MS);
  const page = await context.newPage();
  await page.goto('/teams/ENG');
  await expect.poll(() => issueCount(page)).toBe(50);

  await page.getByRole('button', { name: 'Display' }).click();
  await expect(page.getByRole('radio', { name: 'List' })).toBeVisible();
  await page.evaluate(() => {
    window.__slowZeroTimers = true;
  });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('radio', { name: 'List' })).toHaveCount(0);
  await page.evaluate(() => {
    window.__slowZeroTimers = false;
  });

  await page.getByTestId('issue-1').focus();
  await page.keyboard.press('s');
  await expect(page.getByRole('option', { name: /^Done/ })).toBeVisible();
  // Past the moment the display menu's focus would have come back.
  await page.waitForTimeout(HELD_MS + 300);
  await expect(page.getByRole('option', { name: /^Done/ })).toBeVisible();
  await context.close();
});
