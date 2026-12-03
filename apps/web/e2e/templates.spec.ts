// Issue templates, end to end: an admin saves one from the new issue dialog, a member starts an issue from it, the admin
// deletes it and the member's picker follows; a template of a private team stays closed to whoever is not in the team.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow, restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';
import { type DemoRole, demoEmail } from './helpers/sign-in.ts';

test.describe.configure({ mode: 'serial' });
test.beforeEach(restoreDemoIssuesNow);
test.afterAll(async () => {
  await restoreDemoIssuesNow();
  await restoreDemoLayoutNow();
});

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const opsTeamId = () => process.env.E2E_DEMO_OPS_TEAM_ID as string;

async function open(browser: Browser, baseURL: string | undefined, role: DemoRole, path: string) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

const dialog = (page: Page) => page.getByRole('dialog', { name: 'New issue in Engineering' });

async function pick(page: Page, property: string, option: string | RegExp) {
  await dialog(page).getByRole('button', { name: property, exact: true }).click();
  await page.getByRole('option', { name: option }).first().click();
}

/** The status of a call the page makes with its own session and origin, as the screens do. */
async function status(page: Page, method: string, path: string, body?: unknown): Promise<number> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const response = await fetch(path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return response.status;
    },
    { method, path, body },
  );
}

test('an admin saves a template from the dialog, a member starts an issue from it, and deleting it takes it from the picker', async ({
  browser,
  baseURL,
}) => {
  const admin = await open(browser, baseURL, 'admin', '/teams/ENG');
  await expect(issueTitle(admin.page, 1)).toBeVisible();
  await admin.page.getByTestId('create-issue').click();
  await expect(dialog(admin.page)).toBeVisible();
  await dialog(admin.page).getByRole('textbox', { name: 'Title' }).fill('Crash on save');
  await dialog(admin.page).getByRole('textbox', { name: 'Description' }).click();
  await admin.page.keyboard.type('/che');
  await admin.page.keyboard.press('Enter');
  await admin.page.keyboard.type('steps');
  await pick(admin.page, 'State', /^In Progress/);
  await pick(admin.page, 'Priority', 'High');
  await pick(admin.page, 'Labels', /Bug/);
  await admin.page.keyboard.press('Escape');

  await dialog(admin.page).getByRole('button', { name: 'Save as template' }).click();
  await admin.page.getByRole('textbox', { name: 'Template name' }).fill('Bug report');
  await admin.page.keyboard.press('Enter');
  await expect(admin.page.getByText('Template saved.')).toBeVisible();
  await expect(dialog(admin.page)).toHaveCount(0);

  // A member sees the template in the picker, starts from it and every field is filled.
  const member = await open(browser, baseURL, 'member', '/teams/ENG');
  await expect(issueTitle(member.page, 1)).toBeVisible();
  await member.page.getByTestId('create-issue').click();
  await expect(dialog(member.page)).toBeVisible();
  await expect(dialog(member.page).getByRole('button', { name: 'Save as template' })).toHaveCount(
    0,
  );
  await dialog(member.page).getByRole('combobox', { name: 'Template' }).click();
  await member.page.getByRole('option', { name: 'Bug report' }).click();
  await expect(dialog(member.page).getByRole('textbox', { name: 'Title' })).toHaveValue(
    'Crash on save',
  );
  await expect(dialog(member.page).getByRole('textbox', { name: 'Description' })).toHaveValue(
    '- [ ] steps',
  );
  await expect(dialog(member.page).getByRole('button', { name: /State/ })).toContainText(
    'In Progress',
  );
  await expect(dialog(member.page).getByRole('button', { name: /Priority/ })).toContainText('High');
  await expect(dialog(member.page).getByRole('button', { name: /Labels/ })).toContainText('Bug');
  await dialog(member.page).getByRole('button', { name: 'Create issue' }).click();
  await expect(issueTitle(member.page, 51)).toHaveText('Crash on save', { timeout: 15_000 });

  // The admin deletes it from Settings; the member's picker drops it when the window gets the focus.
  await admin.page.goto('/settings/templates');
  const row = admin.page.getByTestId('templates-team-ENG').getByRole('listitem').filter({
    hasText: 'Bug report',
  });
  await expect(row).toContainText('Title, Description, State, Priority, Labels');
  await row.getByRole('button', { name: 'Delete' }).click();
  await admin.page.getByRole('button', { name: 'Delete template' }).click();
  await expect(row).toHaveCount(0);

  await member.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await member.page.getByTestId('create-issue').click();
  await expect(dialog(member.page)).toBeVisible();
  await expect(dialog(member.page).getByRole('combobox', { name: 'Template' })).toHaveCount(0);
  await admin.context.close();
  await member.context.close();
});

test('a template of a private team is closed to a person who is not in the team, and to one who was removed', async ({
  browser,
  baseURL,
}) => {
  const owner = await open(browser, baseURL, 'owner', '/teams/OPS');
  expect(
    await status(owner.page, 'POST', `/api/w/${workspaceId()}/templates`, {
      name: 'Ops only',
      teamId: opsTeamId(),
      fields: { priority: 1 },
    }),
  ).toBe(201);

  const admin = await open(browser, baseURL, 'admin', '/teams/ENG');
  expect(
    await status(admin.page, 'GET', `/api/w/${workspaceId()}/templates?teamId=${opsTeamId()}`),
  ).toBe(404);
  const member = await open(browser, baseURL, 'member', '/teams/OPS');
  expect(
    await status(member.page, 'GET', `/api/w/${workspaceId()}/templates?teamId=${opsTeamId()}`),
  ).toBe(200);

  // The owner takes the member out of the team: the template is gone for them on the very next request.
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
  expect(
    await status(member.page, 'GET', `/api/w/${workspaceId()}/templates?teamId=${opsTeamId()}`),
  ).toBe(404);
  const everything = await member.page.evaluate(async (ws) => {
    const response = await fetch(`/api/w/${ws}/templates`);
    return ((await response.json()) as { templates: { name: string }[] }).templates.map(
      (t) => t.name,
    );
  }, workspaceId());
  expect(everything).not.toContain('Ops only');
  await owner.context.close();
  await admin.context.close();
  await member.context.close();
});
