// The import screen, end to end, up to the report of a dry run: the real web app, the real import routes and the real runner of
// this checkout (a second server in this process, see `startImportStack`), and the local stand-in of the source. No address of
// the real source is ever reachable from here, and the spec refuses to run when the stack's own server could reach it.
// What the screen does with a finished import (the import, a second run, finishing a move) is not here yet.
import { expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { type ImportStack, startImportStack } from '../../server/src/test/import-stack.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

const WEB = 'http://localhost:23200';
const STACK_PORT = 23150;
const SYNC_MS = 60_000;

let stack: ImportStack;

test.beforeAll(async () => {
  // The servers of the stacks run without a key (see playwright.config.ts), so only this file's server holds one and runs runs.
  stack = await startImportStack({
    databaseUrl: process.env.DATABASE_URL as string,
    port: STACK_PORT,
    appUrl: WEB,
  });
});

test.afterAll(async () => {
  await stack?.stop();
  // What the specs leave behind (a connection and its runs) goes, so another spec starts from an empty import.
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query('delete from import_run where workspace_id = $1', [
      process.env.E2E_DEMO_WORKSPACE_ID,
    ]);
    await db.pool.query('delete from import_connection where workspace_id = $1', [
      process.env.E2E_DEMO_WORKSPACE_ID,
    ]);
  } finally {
    await db.close();
  }
});

/** Sends the import routes of the browser to the second server; the rest goes to the stack. */
async function routeImport(page: Page, sent: string[]) {
  await page.route(/\/api\/w\/[^/]+\/import(\/|$|\?)/, async (route) => {
    const request = route.request();
    sent.push(`${request.method()} ${new URL(request.url()).pathname} ${request.postData() ?? ''}`);
    const response = await route.fetch({ url: request.url().replace(WEB, stack.url) });
    await route.fulfill({ response });
  });
}

const currentStep = (page: Page) =>
  page.getByRole('list', { name: 'Steps of the import' }).locator('[aria-current="step"]');

async function connectWith(page: Page, key: string) {
  await page.getByLabel('Linear API key').fill(key);
  await page.getByRole('button', { name: 'Connect' }).click();
}

test('an owner connects, chooses teams, checks, corrects two people and checks again; the key is never kept', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  const sent: string[] = [];
  await routeImport(page, sent);
  await page.goto('/settings/import');
  await expect(page.getByRole('heading', { name: 'Import from Linear' })).toBeVisible();
  await expect(currentStep(page)).toHaveText('Connect');

  // A key the source refuses: plain words, and the field is empty again.
  await connectWith(page, 'lin_api_not_a_real_key_000000');
  await expect(page.getByRole('alert')).toContainText('Linear did not accept the key.');
  await expect(page.getByLabel('Linear API key')).toHaveValue('');

  // The source is at its limit: its own sentence.
  stack.fake.faults.intercept = () => ({ rateLimited: { retryAfter: 60 } });
  await connectWith(page, stack.fake.keys.owner);
  await expect(page.getByRole('alert')).toContainText("Linear's limit has been reached.");
  stack.fake.faults.intercept = undefined;

  // The right key: the teams it sees.
  await connectWith(page, stack.fake.keys.owner);
  await expect(page.getByRole('heading', { name: 'Choose the teams' })).toBeVisible();
  await expect(currentStep(page)).toHaveText('Teams');
  await page.getByRole('checkbox', { name: /Lab/ }).first().check();
  await page
    .getByRole('checkbox', { name: /Archive Crew/ })
    .first()
    .check();
  await page.getByRole('button', { name: 'Check what would come over' }).click();

  // The report of the first check.
  const report = page.getByTestId('import-report');
  await expect(report).toBeVisible({ timeout: SYNC_MS });
  await expect(currentStep(page)).toHaveText('Check');
  await expect(report.getByRole('heading', { name: 'What is in Linear' })).toBeVisible();
  await expect(page.getByTestId('import-summary')).toBeVisible();

  // Two people who are not matched get the address they have here; nothing is sent until the one button.
  const people = page.getByRole('table', { name: 'People' });
  const toInvite = people.getByRole('row', { name: /To invite/ });
  const toInviteBefore = await toInvite.count();
  expect(toInviteBefore).toBeGreaterThanOrEqual(2);
  for (const [index, address] of ['member@example.test', 'guest@example.test'].entries()) {
    // The next person with a field still open: one that already has an address waiting shows it instead.
    const row = people
      .getByRole('row')
      .filter({ has: page.getByRole('textbox') })
      .first();
    await row.getByRole('textbox').fill(address);
    await row.getByRole('button', { name: 'Use this address' }).click();
    await expect(
      page.getByRole('button', { name: `Check again with ${index + 1} change${index ? 's' : ''}` }),
    ).toBeVisible();
  }
  const runsBefore = sent.filter(
    (line) => line.startsWith('POST') && line.includes('/runs '),
  ).length;
  await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
  await expect(page.getByText('You have changes that are not checked yet.')).toBeVisible();
  // Two corrections, one check.
  await page.getByRole('button', { name: 'Check again with 2 changes' }).click();
  await expect(page.getByTestId('import-run')).toBeVisible();
  await expect(report).toBeVisible({ timeout: SYNC_MS });
  const started = sent.filter((line) => line.startsWith('POST') && line.includes('/runs ')).length;
  expect(started - runsBefore).toBe(1);
  // A person who is matched is named by the name they have here, not the one in the source: the two rows are the two members
  // whose addresses were typed, matched by that address (they never signed in here, which is said next to it, not instead).
  for (const name of ['Member Example', 'Guest Example']) {
    const row = page
      .getByRole('table', { name: 'People' })
      .getByRole('row', { name: new RegExp(name) });
    await expect(row).toContainText('Matched by an address you typed');
    await expect(row).toContainText('Cannot sign in yet');
  }
  await expect(
    page.getByRole('table', { name: 'People' }).getByRole('row', { name: /To invite/ }),
  ).toHaveCount(toInviteBefore - 2);

  // The team Archive Crew would show people here who do not see it in Linear: Import is off until that is confirmed, and then it
  // asks first, naming the teams and the people, with Cancel first. Nothing starts.
  const importButton = page.getByRole('button', { name: 'Import', exact: true });
  await expect(importButton).toBeDisabled();
  await expect(page.getByText('Confirm who will see what, above, to go on.')).toBeVisible();
  await page.getByRole('checkbox', { name: /I have read who will see what/ }).check();
  await expect(importButton).toBeEnabled();
  await importButton.click();
  const asking = page.getByRole('dialog', { name: 'Import these teams?' });
  await expect(asking.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(asking).toContainText('Lab (LAB)');
  await expect(asking).toContainText('Archive Crew (OLD)');
  await expect(asking).toContainText('Owner Example');
  await asking.getByRole('button', { name: 'Cancel' }).click();
  await expect(asking).toHaveCount(0);
  expect(sent.filter((line) => line.includes('"kind":"import"'))).toEqual([]);

  // The key went out only with the request that carries it (twice: once refused for the limit of the source), and is nowhere in
  // the page or its storage.
  const key = stack.fake.keys.owner;
  const withKey = sent.filter((line) => line.includes(key));
  expect(withKey).toHaveLength(2);
  for (const line of withKey) expect(line).toMatch(/^POST \S+\/import\/connection /);
  expect(await page.content()).not.toContain(key);
  const stored = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]),
  );
  expect(stored).not.toContain(key);
  await context.close();
});

test('a member and a guest have no import section', async ({ browser, baseURL }) => {
  for (const role of ['member', 'guest'] as const) {
    const context = await browser.newContext({ baseURL });
    await openSessionAs(context, baseURL, role);
    const page = await context.newPage();
    await page.goto('/settings/import');
    await expect(page).toHaveURL(/\/settings\/profile$/);
    await expect(page.getByRole('link', { name: 'Import from Linear' })).toHaveCount(0);
    await context.close();
  }
});
