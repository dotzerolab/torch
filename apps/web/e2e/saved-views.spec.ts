import { type Browser, expect, type Page, test } from '@playwright/test';
import { DEFAULT_DISPLAY } from '@torch/shared/views';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

test.beforeEach(restoreDemoIssuesNow);
test.afterAll(restoreDemoIssuesNow);

type Role = 'owner' | 'member' | 'guest';

async function pageAs(browser: Browser, baseURL: string | undefined, role: Role, path = '/') {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

const saveDialog = (page: Page) => page.getByRole('dialog', { name: 'Save view' });

/** Saves what is on screen as a view with this name; resolves with the id the address ends with. */
async function saveView(page: Page, name: string, shared = false): Promise<string> {
  await page.getByTestId('save-view').click();
  await saveDialog(page).getByRole('textbox', { name: 'Name' }).fill(name);
  if (shared) await saveDialog(page).getByRole('switch', { name: 'Share with the team' }).check();
  await saveDialog(page).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(/\/teams\/[A-Z]+\/views\/[0-9a-f-]{36}/);
  return new URL(page.url()).pathname.split('/').at(-1) as string;
}

test('a personal view is saved from the filter bar, survives a reload and opens from the sidebar', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await pageAs(browser, baseURL, 'owner', '/teams/ENG?priority=1');
  await expect(page.getByText('Priority: Urgent')).toBeVisible();

  const id = await saveView(page, 'Urgent mine');
  await expect(page.getByRole('heading', { name: 'Urgent mine' })).toBeVisible();
  await expect(page.getByTestId('view-modified')).toHaveCount(0);
  await expect(page.getByTestId(`view-${id}`)).toHaveText('Urgent mine');

  await page.reload();
  await expect(page.getByTestId(`view-${id}`)).toBeVisible();
  await expect(page.getByText('Priority: Urgent')).toBeVisible();

  // From the team page, a click on the view in the sidebar applies it.
  await page.goto('/teams/ENG');
  await expect(page.getByText('Priority: Urgent')).toHaveCount(0);
  await page.getByTestId(`view-${id}`).click();
  await expect(page.getByText('Priority: Urgent')).toBeVisible();
  await expect(page.getByTestId('view-modified')).toHaveCount(0);
  await context.close();
});

test('changing a saved view says Modified and offers Save and Save as new; Save clears it', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await pageAs(browser, baseURL, 'owner', '/teams/ENG?priority=1');
  await saveView(page, 'Urgent mine');

  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('radio', { name: 'Board' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('view-modified')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save as new' })).toBeVisible();

  await page.getByTestId('view-bar').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByTestId('view-modified')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('view-modified')).toHaveCount(0);
  await expect(page.locator('.board')).toBeVisible();
  await context.close();
});

test('a shared view is seen by the member and the guest of the team; only its owner or an admin deletes it', async ({
  browser,
  baseURL,
}) => {
  const owner = await pageAs(browser, baseURL, 'owner', '/teams/ENG?priority=2');
  const id = await saveView(owner.page, 'Everyone board', true);

  for (const role of ['member', 'guest'] as const) {
    const other = await pageAs(browser, baseURL, role, '/teams/ENG');
    await expect(other.page.getByTestId(`view-${id}`)).toHaveText('Everyone board');
    await other.page.getByTestId(`view-${id}`).click();
    await expect(other.page.getByRole('heading', { name: 'Everyone board' })).toBeVisible();
    // A member or a guest does not delete the view of somebody else.
    await expect(other.page.getByRole('button', { name: 'Delete view' })).toHaveCount(0);
    await other.context.close();
  }
  await expect(owner.page.getByRole('button', { name: 'Delete view' })).toBeVisible();
  await owner.context.close();
});

test('a personal view is not listed to anybody else', async ({ browser, baseURL }) => {
  const owner = await pageAs(browser, baseURL, 'owner', '/teams/ENG?priority=3');
  const id = await saveView(owner.page, 'Private to the owner');

  const member = await pageAs(browser, baseURL, 'member', '/teams/ENG');
  await expect(issueTitle(member.page, 1)).toBeVisible();
  await expect(member.page.getByTestId(`view-${id}`)).toHaveCount(0);
  // Its address answers "not available", not the owner's filter.
  await member.page.goto(`/teams/ENG/views/${id}`);
  await expect(member.page.getByTestId('view-unavailable')).toContainText('View not available');
  await member.page.getByRole('link', { name: /Back to Engineering/ }).click();
  await expect(member.page).toHaveURL(/\/teams\/ENG$/);
  await member.context.close();
  await owner.context.close();
});

test('a view of a private team is not available to a guest who is not in it', async ({
  browser,
  baseURL,
}) => {
  const owner = await pageAs(browser, baseURL, 'owner', '/teams/OPS?priority=1');
  const id = await saveView(owner.page, 'Ops board', true);

  const member = await pageAs(browser, baseURL, 'member', '/teams/OPS');
  await expect(member.page.getByTestId(`view-${id}`)).toHaveText('Ops board');
  const guest = await pageAs(browser, baseURL, 'guest', `/teams/OPS/views/${id}`);
  await expect(guest.page.getByTestId('view-unavailable')).toBeVisible();
  await expect(guest.page.getByTestId(`view-${id}`)).toHaveCount(0);
  await guest.context.close();
  await member.context.close();
  await owner.context.close();
});

test('a view that names a state that is gone shows the unavailable chip, and the chip can be removed', async ({
  browser,
  baseURL,
}) => {
  const db = createDb(process.env.DATABASE_URL as string);
  let id: string;
  try {
    const made = await db.pool.query<{ id: string }>(
      `insert into saved_view (workspace_id, team_id, owner_id, name, filters, display, shared)
       select w.id, t.id, m.id, 'Gone state', $1::jsonb, $2::jsonb, false
         from workspace w
         join team t on t.workspace_id = w.id and t.key = 'ENG'
         join member m on m.workspace_id = w.id and m.email = 'owner@example.test'
        where w.slug = 'demo'
       returning id`,
      [
        JSON.stringify({ state: ['99999999-9999-4999-8999-999999999999'] }),
        JSON.stringify(DEFAULT_DISPLAY),
      ],
    );
    id = (made.rows[0] as { id: string }).id;
  } finally {
    await db.close();
  }

  const { context, page } = await pageAs(browser, baseURL, 'owner', `/teams/ENG/views/${id}`);

  await expect(page.getByRole('heading', { name: 'Gone state' })).toBeVisible();
  // It still filters (the list is not silently widened), and says so.
  await expect(page.locator('[data-stale="true"]')).toBeVisible();
  await page.locator('[data-stale="true"]').getByRole('button').click();
  await expect(page.locator('[data-stale="true"]')).toHaveCount(0);
  await expect(page.getByTestId('view-modified')).toBeVisible();
  await context.close();
});
