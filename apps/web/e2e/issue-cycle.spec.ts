// The cycle of an issue, end to end: put an issue in a cycle from its page, see it after a reload and in the list, and the
// write that was made offline for a cycle that closed meanwhile: it is refused, the row goes back, a message says why, and
// nothing is queued again.
import { expect, test } from '@playwright/test';
import { completeCycle, seedCycles } from './helpers/cycles.ts';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueRow } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

let cycles: { running: string; next: string };
test.beforeEach(async () => {
  await restoreDemoIssuesNow();
  cycles = await seedCycles();
});
test.afterAll(restoreDemoIssuesNow);

async function openIssue(
  browser: import('@playwright/test').Browser,
  baseURL: string | undefined,
  identifier: string,
) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  await page.goto(`/issues/${identifier}`);
  const properties = page.getByRole('group', { name: 'Properties' });
  const cycle = properties.getByRole('button', { name: 'Cycle' });
  await expect(cycle).toBeVisible();
  return { context, page, cycle };
}

test('an issue put in a cycle from its page keeps it after a reload, and the list shows it as a chip', async ({
  browser,
  baseURL,
}) => {
  const { context, page, cycle } = await openIssue(browser, baseURL, 'ENG-1');
  await expect(cycle).toContainText('No cycle');

  await cycle.click();
  // The reload must not outrun the write: wait for the server's answer to it.
  const answered = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
  );
  await page.getByRole('option', { name: /^Cycle 1/ }).click();
  await expect(cycle).toContainText('Cycle 1');
  expect((await answered).status()).toBe(200);

  await page.reload();
  await expect(cycle).toContainText('Cycle 1');

  await page.goto('/teams/ENG?props=identifier,state,cycle');
  await expect(issueRow(page, 1).getByText('Cycle 1')).toBeVisible();
  await context.close();
});

test('a cycle that closed while the write waited offline is refused: the row goes back, the message is shown, nothing is queued', async ({
  browser,
  baseURL,
}) => {
  const { context, page, cycle } = await openIssue(browser, baseURL, 'ENG-2');
  const PATCHES = '**/api/w/*/issues/*';
  await context.route(PATCHES, (route) =>
    route.request().method() === 'PATCH' ? route.abort('connectionfailed') : route.continue(),
  );

  await cycle.click();
  await page.getByRole('option', { name: /^Cycle 2/ }).click();
  // The change shows at once, and the write waits on the device.
  await expect(cycle).toContainText('Cycle 2');
  await expect(page.getByTestId('offline-banner')).toBeVisible();

  // The cycle closes while the device is offline, then the connection comes back.
  await completeCycle(cycles.next);
  await context.unroute(PATCHES);

  await expect(page.getByText('This cycle is closed. Choose another cycle.')).toBeVisible({
    timeout: 20_000,
  });
  await expect(cycle).toContainText('No cycle');
  await expect(page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 20_000 });

  // Nothing is sent again: a reload shows the issue without a cycle and no waiting write.
  await page.reload();
  await expect(cycle).toContainText('No cycle');
  await expect(page.getByTestId('offline-banner')).toHaveCount(0);
  await context.close();
});
