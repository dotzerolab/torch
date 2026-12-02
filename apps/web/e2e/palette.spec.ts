import { type Browser, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { openSessionAs } from './helpers/session.ts';
import { demoEmail } from './helpers/sign-in.ts';

// The specs change who is in a team and write descriptions, one after the other; later specs expect the seeded layout.
test.describe.configure({ mode: 'serial' });

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const opsTeamId = () => process.env.E2E_DEMO_OPS_TEAM_ID as string;

// Words that exist in no title and no other description.
const ENG_WORD = 'zxqengword';
const OPS_WORD = 'zxqopsword';

async function withDatabase<T>(
  run: (pool: ReturnType<typeof createDb>['pool']) => Promise<T>,
): Promise<T> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    return await run(db.pool);
  } finally {
    await db.close();
  }
}

async function describeIssue(teamKey: string, number: number, description: string) {
  await withDatabase((pool) =>
    pool.query(
      `update issue set description = $1
        where workspace_id = $2 and number = $3
          and team_id = (select id from team where workspace_id = $2 and key = $4)`,
      [description, workspaceId(), number, teamKey],
    ),
  );
}

test.beforeAll(async () => {
  await describeIssue('ENG', 7, `The ${ENG_WORD} lives only in this description.`);
  await describeIssue('OPS', 4, `The ${OPS_WORD} lives only in this description.`);
});
test.afterAll(async () => {
  await describeIssue('ENG', 7, '');
  await describeIssue('OPS', 4, '');
  await restoreDemoLayoutNow();
});

async function open(
  browser: Browser,
  baseURL: string | undefined,
  role: 'owner' | 'member' | 'guest',
) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto('/teams/ENG');
  await expect(page.getByTestId('issue-title-3')).toBeVisible();
  return { context, page };
}

const palette = (page: Page) => page.getByRole('dialog', { name: 'Search' });
const field = (page: Page) => page.getByRole('combobox');

async function openPalette(page: Page) {
  await page.keyboard.press('ControlOrMeta+k');
  await expect(palette(page)).toBeVisible();
}

async function memberId(role: 'member'): Promise<string> {
  return withDatabase(async (pool) => {
    const found = await pool.query<{ id: string }>(
      'select id from member where workspace_id = $1 and email = $2',
      [workspaceId(), demoEmail(role)],
    );
    return (found.rows[0] as { id: string }).id;
  });
}

test('Cmd+K focuses the input, and Escape closes the palette', async ({ browser, baseURL }) => {
  const { context, page } = await open(browser, baseURL, 'owner');

  await openPalette(page);
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('Escape');

  await expect(palette(page)).toHaveCount(0);
  await context.close();
});

test('a word that exists only in a description finds the issue, and Enter opens it', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await open(browser, baseURL, 'owner');
  await openPalette(page);

  await page.keyboard.type(ENG_WORD);

  const hit = page.getByRole('option', { name: /ENG-7/ });
  await expect(hit).toBeVisible();
  await expect(hit.locator('mark')).toHaveText(ENG_WORD);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/issues\/ENG-7$/);
  await expect(palette(page)).toHaveCount(0);
  await context.close();
});

test('the guest does not find the issue of a private team; a member of it does', async ({
  browser,
  baseURL,
}) => {
  const guest = await open(browser, baseURL, 'guest');
  const member = await open(browser, baseURL, 'member');

  await openPalette(member.page);
  await member.page.keyboard.type(OPS_WORD);
  await expect(member.page.getByRole('option', { name: /OPS-4/ })).toBeVisible();

  await openPalette(guest.page);
  await guest.page.keyboard.type(OPS_WORD);
  await expect(guest.page.getByText('Nothing found.')).toBeVisible();
  await expect(guest.page.getByRole('option')).toHaveCount(0);
  await guest.context.close();
  await member.context.close();
});

test('after the owner removes a member from the private team, that member no longer finds it, without a reload', async ({
  browser,
  baseURL,
}) => {
  const owner = await open(browser, baseURL, 'owner');
  const member = await open(browser, baseURL, 'member');
  await openPalette(member.page);
  await member.page.keyboard.type(OPS_WORD);
  await expect(member.page.getByRole('option', { name: /OPS-4/ })).toBeVisible();
  await member.page.keyboard.press('Escape');

  const removed = await owner.page.evaluate(
    async ({ workspace, team, person }) =>
      (await fetch(`/api/w/${workspace}/teams/${team}/members/${person}`, { method: 'DELETE' }))
        .status,
    { workspace: workspaceId(), team: opsTeamId(), person: await memberId('member') },
  );
  expect(removed).toBeLessThan(300);

  await openPalette(member.page);
  await member.page.keyboard.type(OPS_WORD);
  await expect(member.page.getByText('Nothing found.')).toBeVisible();
  await expect(member.page.getByRole('option')).toHaveCount(0);
  await member.context.close();
  await owner.context.close();
});
