import { type Browser, expect, type Page, test } from '@playwright/test';
import { FIRST_SYNC_MS } from './helpers/budgets.ts';
import { issueTitle, renameIssue } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';
import type { DemoRole } from './helpers/sign-in.ts';

// These specs are about sync, so they start from a session; the sign-in screens have their own spec (auth.spec.ts). A
// sign-in link is limited to five per address per 15 minutes, auth.spec.ts already asks for three for the owner, and
// a retried test asks again: with a link here the first retry of this file left no link for the next test, which then
// failed with "no email" instead of showing what went wrong in the first.
async function openAs(
  browser: Browser,
  baseURL: string | undefined,
  role: DemoRole,
): Promise<Page> {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('workspace-name')).toBeVisible();
  return page;
}

test("an owner's title edit reaches a member's open page within 5 s and survives reload", async ({
  browser,
  baseURL,
}) => {
  const owner = await openAs(browser, baseURL, 'owner');
  const member = await openAs(browser, baseURL, 'member');
  await expect(issueTitle(member, 3)).toHaveText('ENG issue 3', { timeout: FIRST_SYNC_MS });

  const title = `Synced ${crypto.randomUUID().slice(0, 8)}`;
  await renameIssue(owner, 3, title);

  await expect(issueTitle(member, 3)).toHaveText(title, { timeout: 5000 });
  await owner.reload();
  // A reloaded page draws the list from its device copy before the states arrive, so the row waits for them.
  await expect(issueTitle(owner, 3)).toHaveText(title, { timeout: FIRST_SYNC_MS });
  await member.context().close();
  await owner.context().close();
});

test('a rejected write rolls back the title and shows a translated message', async ({
  browser,
  baseURL,
}) => {
  const owner = await openAs(browser, baseURL, 'owner');
  await owner.route('**/api/w/*/issues/*', (route) =>
    route.fulfill({
      status: 400,
      json: { error: 'invalid_state', message: 'developer text that the page must not show' },
    }),
  );

  await renameIssue(owner, 4, 'Will be rejected');

  await expect(owner.getByTestId('mutation-error')).toHaveText(
    "The state does not belong to the issue's team.",
  );
  await expect(issueTitle(owner, 4)).toHaveText('ENG issue 4');
  await owner.context().close();
});
