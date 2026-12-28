// The import screen, end to end, up to the report of a dry run: the real web app, the real import routes and the real runner of
// this checkout (a second server in this process, see `startImportStack`), and the local stand-in of the source. No address of
// the real source is ever reachable from here, and the spec refuses to run when the stack's own server could reach it.
// What the screen does with a finished import (the import, a second run, finishing a move) is not here yet.
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { readStorageConfig } from '../../server/src/files/config.ts';
import { createS3Storage } from '../../server/src/files/storage.ts';
import { type ImportStack, startImportStack } from '../../server/src/test/import-stack.ts';
import { editIssue } from '../../server/src/test/linear/fixtures.ts';
import { issueTitle, renameIssue } from './helpers/issues.ts';
import { clearMailbox, latestInviteLink } from './helpers/mailpit.ts';
import { addSecondWorkspace } from './helpers/second-workspace.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

const WEB = 'http://localhost:23200';
const STACK_PORT = 23150;
const SYNC_MS = 60_000;

let stack: ImportStack;

test.beforeAll(async () => {
  // The servers of the stacks run without a key (see playwright.config.ts), so only this file's server holds one and runs runs.
  // The storage of the stack's own server: a picture an import copied is then served like any other.
  const config = readStorageConfig({
    ...process.env,
    S3_BUCKET: process.env.E2E_S3_BUCKET || 'e2e-attachments',
  });
  if (!config) throw new Error('e2e needs the storage service (S3_ENDPOINT)');
  stack = await startImportStack({
    databaseUrl: process.env.DATABASE_URL as string,
    port: STACK_PORT,
    appUrl: WEB,
    storage: createS3Storage(config),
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

/**
 * A file that was not copied is answered with its address at the source. The browser must never follow it: the file route
 * is asked here first, and such an answer is dropped.
 */
async function neverTheSource(context: BrowserContext) {
  await context.route(/\/api\/w\/[^/]+\/files\//, async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const target = response.headers().location ?? '';
    if (/^https?:\/\/[^/]*linear\.app/.test(target)) await route.abort();
    else await route.fulfill({ response });
  });
}

const currentStep = (page: Page) =>
  page.getByRole('list', { name: 'Steps of the import' }).locator('[aria-current="step"]');

/** The title of an issue of a team of the workspace as the database holds it. */
async function titleOnServer(workspaceId: string, number: string): Promise<string | undefined> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const found = await db.pool.query<{ title: string }>(
      `select i.title from issue i join team t on t.id = i.team_id
        where i.workspace_id = $1 and t.key = 'OLD' and i.number = $2`,
      [workspaceId, number],
    );
    return found.rows[0]?.title;
  } finally {
    await db.close();
  }
}

/** Moves around inside the app: a reload would bring back the first workspace of the person. */
async function openImportSettings(page: Page) {
  await page
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('link', { name: 'Settings' })
    .click();
  await page
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('link', { name: 'Import from Linear' })
    .click();
  await expect(page.getByRole('heading', { name: 'Import from Linear' })).toBeVisible();
}

async function openTeam(page: Page, name: string) {
  await page
    .getByRole('navigation', { name: 'Sidebar' })
    .getByRole('link', { name, exact: true })
    .click();
}

async function connectWith(page: Page, key: string) {
  await page.getByLabel('Linear API key').fill(key);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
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
  // whose addresses were typed, matched by that address (whether they have signed in decides if "Cannot sign in yet" is said next to it, which the unit tests of the table cover).
  for (const name of ['Member Example', 'Guest Example']) {
    const row = page
      .getByRole('table', { name: 'People' })
      .getByRole('row', { name: new RegExp(name) });
    await expect(row).toContainText('Matched by an address you typed');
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
  const asking = page.getByRole('dialog', { name: /^Import these teams into .+\?$/ });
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

/** Somebody of the source who has no account here: the import keeps their issues, an invite lets them in. */
const COLLEAGUE = 'farah.haddad@example.test';

test('a whole import: confirm, import, read the history and its picture, invite a person who finds their issue, change on both sides, import again, finish the move, a new issue', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({ baseURL });
  await neverTheSource(context);
  await openSessionAs(context, baseURL, 'owner');
  const second = await addSecondWorkspace(context);
  await clearMailbox(COLLEAGUE);
  // The issue of this story gets a picture in its text and somebody to work on it.
  const { world } = stack.fake;
  const sold = world.issues.find((issue) => issue.title === 'Sell the shelving');
  const colleague = world.users.find((user) => user.email === COLLEAGUE);
  if (!sold || !colleague) throw new Error('the stand-in has no such issue or person');
  editIssue(world, sold.id, {
    description: 'The shelf to sell: ![the shelf](FILES://pixel.png)',
    assigneeId: colleague.id,
  });
  const last = Math.max(
    ...world.issues.filter((i) => i.teamId === sold.teamId).map((i) => i.number as number),
  );
  // Only one team of the source is imported here, with the world of the stand-in as it is: what hangs on the other teams
  // (initiatives, views, relations) is part of what a choice of some teams meets.
  try {
    const page = await context.newPage();
    const sent: string[] = [];
    await routeImport(page, sent);
    await page.goto('/');
    await page.getByRole('button', { name: 'Switch workspace' }).click();
    await page.getByText(second.name).click();
    await expect(page.getByTestId('workspace-name').first()).toContainText(second.name);
    await openImportSettings(page);

    // Before anything is sent: this is the workspace the spec made. A page that went back to the first workspace would import a
    // whole company into the demo one, and there is no undo; the screen says where the data goes, and so does this check.
    await expect(page.getByTestId('import-target')).toHaveText(
      `The data will be imported into ${second.name}.`,
    );

    // First run: the retired team of the source (4 issues), checked, read, confirmed, imported.
    await connectWith(page, stack.fake.keys.owner);
    await page
      .getByRole('checkbox', { name: /Archive Crew/ })
      .first()
      .check();
    await page.getByRole('button', { name: 'Check what would come over' }).click();
    const report = page.getByTestId('import-report');
    await expect(report).toBeVisible({ timeout: SYNC_MS });
    const tick = page.getByRole('checkbox', { name: /I have read who will see what/ });
    if (await tick.isVisible()) await tick.check();
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const asking = page.getByRole('dialog', {
      name: `Import these teams into ${second.name}?`,
    });
    await expect(asking).toContainText('Archive Crew (OLD)');
    await expect(asking.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await asking.getByRole('button', { name: 'Import now' }).click();

    // It runs by itself; the page follows it to the end.
    await expect(currentStep(page)).toHaveText('Import');
    await expect(page.getByRole('heading', { name: 'The import finished' })).toBeVisible({
      timeout: 120_000,
    });
    await expect(page.getByTestId('import-held')).toContainText('Archive Crew');

    // The team is held: a new issue is refused where it is offered.
    await openTeam(page, 'Archive Crew');
    const create = page.getByTestId('create-issue');
    await expect(create).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByText('Sell the shelving').first()).toBeVisible({ timeout: SYNC_MS });

    // An imported issue says where it came from, and has no actor.
    await page.getByText('Sell the shelving').first().click();
    await page.getByRole('link', { name: 'Open full page' }).click();
    const history = page.getByTestId('activity-row');
    const imported = history.filter({ hasText: 'Imported from Linear as OLD-' });
    await expect(imported).toHaveCount(1, { timeout: SYNC_MS });
    const number = ((await imported.textContent()) ?? '').match(/OLD-(\d+)/)?.[1];
    if (!number) throw new Error('the history line has no number');
    await expect(history.filter({ hasText: /imported this/ })).toHaveCount(0);
    // The picture in its text was copied, and this server serves it.
    const picture = page.getByRole('img', { name: 'the shelf' }).first();
    await expect(picture).toBeVisible({ timeout: SYNC_MS });
    await expect
      .poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBeGreaterThan(0);
    expect(await picture.getAttribute('src')).toContain(`/api/w/${second.id}/files/`);

    // The colleague has not joined: invited from the import screen, they find the issue that is theirs.
    await page.keyboard.press('Escape');
    await openImportSettings(page);
    await page
      .getByTestId('import-invites')
      .getByRole('button', { name: /Farah Haddad/ })
      .click();
    // The form opens filled in once the members page has its list, which over the development server's plain HTTP waits
    // for a connection behind the open sync requests.
    const invite = page.getByRole('dialog');
    await expect(invite.getByLabel('Email', { exact: true })).toHaveValue(COLLEAGUE, {
      timeout: SYNC_MS,
    });
    await expect(invite.getByRole('checkbox', { name: /Archive Crew/ })).toBeChecked();
    await invite.getByTestId('invite-submit').click();
    await expect(page.getByTestId(`invite-${COLLEAGUE}`)).toBeVisible({ timeout: SYNC_MS });
    const joining = await browser.newContext({ baseURL });
    await neverTheSource(joining);
    try {
      const theirs = await joining.newPage();
      await theirs.goto(await latestInviteLink(COLLEAGUE));
      await theirs.getByLabel('Your name').fill('Farah Haddad');
      await theirs.getByTestId('invite-accept').click();
      await expect(theirs.getByTestId('workspace-name').first()).toContainText(second.name);
      await theirs
        .getByRole('navigation', { name: 'Sidebar' })
        .getByRole('link', { name: 'My issues' })
        .click();
      await expect(theirs.getByText('Sell the shelving').first()).toBeVisible({ timeout: SYNC_MS });
    } finally {
      await joining.close();
    }

    // Changed here and there: the title of the same issue, on both sides.
    editIssue(world, sold.id, { title: 'Sell the shelving (Linear)' });
    await openTeam(page, 'Archive Crew');
    await renameIssue(page, number, 'Sell the shelving (here)');
    await expect(issueTitle(page, number)).toHaveText('Sell the shelving (here)');
    // The edit is on the server before the second check reads it (it goes through the queue of the page, not at once).
    await expect
      .poll(() => titleOnServer(second.id, number), { timeout: SYNC_MS })
      .toBe('Sell the shelving (here)');

    // Second run, from the same screen with a new key: the conflict is shown in words.
    await openImportSettings(page);
    await page.getByRole('button', { name: 'Check again (new key)' }).click();
    await connectWith(page, stack.fake.keys.owner);
    await expect(page.getByRole('checkbox', { name: /Archive Crew/ })).toBeChecked();
    await page.getByRole('button', { name: 'Check what would come over' }).click();
    await expect(report).toBeVisible({ timeout: SYNC_MS });
    const conflicts = page.getByRole('table', { name: 'Fields changed on both sides' });
    const conflict = conflicts.getByRole('row', { name: /OLD-/ });
    await expect(conflict).toContainText('Title');
    await expect(conflict).toContainText('Sell the shelving (here)');
    await expect(conflict).toContainText('Sell the shelving (Linear)');
    await expect(page.getByRole('radio', { name: /Keep what is here/ })).toBeChecked();
    const again = page.getByRole('checkbox', { name: /I have read who will see what/ });
    if (await again.isVisible()) await again.check();
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByRole('button', { name: 'Import now' }).click();
    await expect(page.getByRole('heading', { name: 'The import finished' })).toBeVisible({
      timeout: 120_000,
    });

    // Finish the move: it asks, names the team, starts with nothing ticked, and says it cannot be undone.
    await page.getByRole('button', { name: 'Finish the move' }).click();
    const finish = page.getByRole('dialog', { name: /^Finish the move in .+\?$/ });
    await expect(finish).toContainText('This cannot be undone.');
    await expect(finish.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(finish.getByRole('button', { name: 'Finish the move' })).toBeDisabled();
    await finish.getByRole('checkbox', { name: /Archive Crew/ }).check();
    await finish.getByRole('button', { name: 'Finish the move' }).click();
    await expect(page.getByText(/The move is finished for Archive Crew/)).toBeVisible();

    // The team takes new issues now, numbered after the highest one.
    await openTeam(page, 'Archive Crew');
    await expect(page.getByTestId('create-issue')).not.toHaveAttribute('aria-disabled', 'true');
    await page.getByTestId('create-issue').click();
    const dialog = page.getByRole('dialog', { name: 'New issue in Archive Crew' });
    await dialog.getByRole('textbox', { name: 'Title' }).fill('First issue after the move');
    await dialog.getByRole('button', { name: 'Create issue' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(issueTitle(page, String(last + 1))).toHaveText('First issue after the move', {
      timeout: SYNC_MS,
    });
  } finally {
    await second.remove();
    await context.close();
  }
});

test('a run that loses its key says so, asks for a key of the same organization, and goes on with it', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const second = await addSecondWorkspace(context);
  try {
    const page = await context.newPage();
    await routeImport(page, []);
    await page.goto('/');
    await page.getByRole('button', { name: 'Switch workspace' }).click();
    await page.getByText(second.name).click();
    await openImportSettings(page);
    await connectWith(page, stack.fake.keys.owner);
    await page
      .getByRole('checkbox', { name: /Archive Crew/ })
      .first()
      .check();
    await page.getByRole('button', { name: 'Check what would come over' }).click();
    await expect(page.getByTestId('import-report')).toBeVisible({ timeout: SYNC_MS });
    const tick = page.getByRole('checkbox', { name: /I have read who will see what/ });
    if (await tick.isVisible()) await tick.check();
    await page.getByRole('button', { name: 'Import', exact: true }).click();

    // The source stops accepting the key as soon as the import starts to read.
    stack.fake.faults.intercept = () => ({
      status: 401,
      body: JSON.stringify({
        errors: [{ message: 'x', extensions: { code: 'AUTHENTICATION_ERROR' } }],
      }),
    });
    await page.getByRole('button', { name: 'Import now' }).click();
    const run = page.getByTestId('import-run');
    await expect(run).toHaveAttribute('data-status', 'paused', { timeout: SYNC_MS });
    await expect(run).toContainText('Linear stopped accepting the key.');

    // A key of the same organization resumes it, and the page follows it to the end.
    stack.fake.faults.intercept = undefined;
    await page.getByLabel('Linear API key').fill(stack.fake.keys.owner);
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(page.getByRole('heading', { name: 'The import finished' })).toBeVisible({
      timeout: 120_000,
    });
    expect(await page.content()).not.toContain(stack.fake.keys.owner);
  } finally {
    stack.fake.faults.intercept = undefined;
    await second.remove();
    await context.close();
  }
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
