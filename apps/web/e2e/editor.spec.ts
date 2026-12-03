// The Markdown editor, end to end: the `/`, `@` and `#` menus in the create dialog, who the `@` menu offers in a private
// team, where `#` finds issues, and a comment that links an identifier. The components of the comments and documents run
// on the harness page (see harness/main.tsx).
import { type Browser, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow, restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { openSessionAs } from './helpers/session.ts';
import { type DemoRole, demoEmail } from './helpers/sign-in.ts';

test.describe.configure({ mode: 'serial' });
test.beforeEach(restoreDemoIssuesNow);
test.afterAll(async () => {
  await restoreDemoIssuesNow();
  await restoreDemoLayoutNow();
});

async function open(browser: Browser, baseURL: string | undefined, role: DemoRole, path: string) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const opsTeamId = () => process.env.E2E_DEMO_OPS_TEAM_ID as string;

const dialog = (page: Page, team: string) =>
  page.getByRole('dialog', { name: `New issue in ${team}` });
const description = (page: Page, team: string) =>
  dialog(page, team).getByRole('textbox', { name: 'Description' });
const menu = (page: Page) => page.getByRole('listbox', { name: 'Suggestions' });

async function openCreate(page: Page, team: string) {
  await page.getByTestId('create-issue').click();
  await expect(dialog(page, team)).toBeVisible();
}

test('"/h1" and Enter write a heading marker; Escape closes only the menu; undo takes the insert back', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await open(browser, baseURL, 'owner', '/teams/ENG');
  await openCreate(page, 'Engineering');
  const field = description(page, 'Engineering');

  await field.click();
  await page.keyboard.type('/h1');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('# ');
  await expect(menu(page)).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).toHaveValue('/h1');

  // With the menu open Escape puts the menu away and the dialog stays; the next Escape closes the dialog.
  await field.fill('');
  await page.keyboard.type('/che');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(dialog(page, 'Engineering')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page, 'Engineering')).toHaveCount(0);
  await context.close();
});

test('an e-mail address or a URL never opens a menu', async ({ browser, baseURL }) => {
  const { context, page } = await open(browser, baseURL, 'owner', '/teams/ENG');
  await openCreate(page, 'Engineering');

  await description(page, 'Engineering').click();
  await page.keyboard.type('write to a@example.test or see https://example.test/p and C# ok');

  await expect(menu(page)).toHaveCount(0);
  await context.close();
});

test('in a private team of two people "@" offers exactly those two, and the list follows a removal on focus', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await open(browser, baseURL, 'owner', '/teams/OPS');
  await openCreate(page, 'Operations');
  const field = description(page, 'Operations');

  await field.click();
  await page.keyboard.type('@');
  await expect(menu(page).getByRole('option')).toHaveCount(2);
  await expect(menu(page).getByRole('option', { name: /Owner Example/ })).toBeVisible();
  await expect(menu(page).getByRole('option', { name: /Member Example/ })).toBeVisible();
  await expect(menu(page).getByRole('option', { name: /Admin Example/ })).toHaveCount(0);

  // The owner takes the member out of the team; focusing the field again reads the list again.
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query(
      `delete from team_member where workspace_id = $1 and team_id = $2
         and member_id = (select id from member where workspace_id = $1 and email = $3)`,
      [workspaceId(), opsTeamId(), demoEmail('member')],
    );
  } finally {
    await db.close();
  }
  await page.keyboard.press('Escape');
  await dialog(page, 'Operations').getByRole('textbox', { name: 'Title' }).click();
  await field.click();
  await field.fill('');
  await page.keyboard.type('@');
  await expect(menu(page).getByRole('option')).toHaveCount(1);
  await expect(menu(page).getByRole('option', { name: /Owner Example/ })).toBeVisible();
  await context.close();
});

test('"#" finds an issue of another visible team, and never one of a private team the person is not in', async ({
  browser,
  baseURL,
}) => {
  const owner = await open(browser, baseURL, 'owner', '/teams/OPS');
  await openCreate(owner.page, 'Operations');
  await description(owner.page, 'Operations').click();
  await owner.page.keyboard.type('see #ENG-3');
  await expect(menu(owner.page).getByRole('option', { name: /^ENG-3 / })).toBeVisible();
  await owner.page.keyboard.press('Enter');
  await expect(description(owner.page, 'Operations')).toHaveValue('see ENG-3 ');
  await owner.context.close();

  const admin = await open(browser, baseURL, 'admin', '/teams/ENG');
  await openCreate(admin.page, 'Engineering');
  await description(admin.page, 'Engineering').click();
  await admin.page.keyboard.type('#OPS-3');
  await expect(admin.page.getByText('No issue found.')).toBeVisible();
  await expect(menu(admin.page).getByRole('option')).toHaveCount(0);
  await admin.context.close();
});

test('a comment that names an issue shows it as a link, and a hidden team stays text', async ({
  browser,
  baseURL,
}) => {
  const db = createDb(process.env.DATABASE_URL as string);
  let team: string;
  let issue: string;
  try {
    const found = await db.pool.query<{ team: string; issue: string }>(
      `select t.id as team, i.id as issue from issue i join team t on t.id = i.team_id
        where t.workspace_id = $1 and t.key = 'ENG' order by i.number limit 1`,
      [workspaceId()],
    );
    team = (found.rows[0] as { team: string }).team;
    issue = (found.rows[0] as { issue: string }).issue;
  } finally {
    await db.close();
  }
  const { context, page } = await open(
    browser,
    baseURL,
    'admin',
    `/e2e/harness/index.html?${new URLSearchParams({ view: 'issue', team, issue })}`,
  );
  await expect(page.getByRole('textbox', { name: 'Write a comment' })).toBeEnabled();
  const text = `Related to ENG-2 and OPS-2 ${crypto.randomUUID().slice(0, 8)}`;

  await page.getByRole('textbox', { name: 'Write a comment' }).fill(text);
  await page.keyboard.press('Control+Enter');

  const comment = page.locator('.comment__body', { hasText: text });
  await expect(comment).toBeVisible();
  await expect(comment.getByRole('link', { name: 'ENG-2' })).toHaveAttribute(
    'href',
    '/issues/ENG-2',
  );
  await expect(comment.getByRole('link', { name: 'OPS-2' })).toHaveCount(0);
  await context.close();
});

test('the document editor offers the menus', async ({ browser, baseURL }) => {
  const db = createDb(process.env.DATABASE_URL as string);
  let team: string;
  try {
    const found = await db.pool.query<{ id: string }>(
      `select id from team where workspace_id = $1 and key = 'ENG'`,
      [workspaceId()],
    );
    team = (found.rows[0] as { id: string }).id;
  } finally {
    await db.close();
  }
  const { context, page } = await open(
    browser,
    baseURL,
    'member',
    `/e2e/harness/index.html?${new URLSearchParams({ view: 'documents', team })}`,
  );
  await page.getByRole('button', { name: 'New document' }).click();

  await page.getByRole('textbox', { name: 'Document text' }).click();
  await page.keyboard.type('/che');

  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole('option', { name: 'Checklist' })).toBeVisible();
  await context.close();
});
