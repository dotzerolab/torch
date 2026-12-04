import type { Page } from '@playwright/test';

/**
 * Waits until a dialog that has just closed has handed the focus back. The hand-back is a timer of its own (0 ms, queued
 * when the dialog unmounts): a shortcut pressed before it has run opens the next dialog, and the timer then takes the focus
 * away from it, so the first characters typed go to the opener and the dialog's own focus trap selects what was typed. A
 * person cannot be that quick; a spec can. Timers of the same delay run in the order they were queued, so a timer queued
 * now runs after the one of the dialog.
 */
export async function focusHandedBack(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}
