// Projects, end to end: an owner makes a project for ENG, adds a milestone, puts an issue in the project and the milestone,
// posts an at-risk update and, after a reload, the header says so, the milestone is counted and the issue shows the project.
// A guest who does not see the project's team gets a 404 for it, and a second window sees an update after it gets focus.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueRow } from './helpers/issues.ts';
import { clearProjects, createProjectAs, teamIdOf } from './helpers/projects.ts';
import { openSessionAs } from './helpers/session.ts';
import type { DemoRole } from './helpers/sign-in.ts';

test.describe.configure({ mode: 'serial' });

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;

async function cleanUp() {
  await clearProjects();
  await restoreDemoIssuesNow();
}
test.beforeEach(cleanUp);
test.afterAll(cleanUp);

async function person(browser: Browser, baseURL: string | undefined, role: DemoRole, path: string) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

const header = (page: Page) => page.getByTestId('project-header');

test('create a project, add a milestone, put an issue in it, post an at-risk update: it all survives a reload', async ({
  browser,
  baseURL,
}) => {
  const owner = await person(browser, baseURL, 'owner', '/projects');
  const { page } = owner;

  // The project, from the keyboard: `c` opens the dialog.
  await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New project' });
  await dialog.getByLabel('Name').fill('Apollo');
  await dialog.getByLabel('Engineering').check();
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: 'Apollo' })).toBeVisible();
  const projectUrl = page.url();
  await expect(header(page)).toContainText('No update yet');

  // The milestone: type the name and press Enter.
  await page.getByLabel('Milestone name').first().fill('Beta');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(/^milestone-/)).toHaveCount(1);
  await expect(page.getByTestId(/^milestone-/)).toContainText('Beta');

  // An issue goes into the project and the milestone, from its page.
  await page.goto('/issues/ENG-1');
  const properties = page.getByRole('group', { name: 'Properties' });
  await properties.getByRole('button', { name: 'Project' }).click();
  const patched = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
  );
  await page.getByRole('option', { name: 'Apollo' }).click();
  expect((await patched).status()).toBe(200);
  await expect(properties.getByRole('button', { name: 'Project' })).toContainText('Apollo');
  await properties.getByRole('button', { name: 'Milestone' }).click();
  const patchedAgain = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
  );
  await page.getByRole('option', { name: 'Beta' }).click();
  expect((await patchedAgain).status()).toBe(200);

  // The update, at risk.
  await page.goto(`${projectUrl}?tab=updates`);
  await page.getByLabel('Health').selectOption('at_risk');
  await page.getByLabel('What changed?').fill('The beta is a week late');
  await page.getByRole('button', { name: 'Post update' }).click();
  await expect(header(page)).toContainText('At risk');
  await expect(page.getByTestId(/^update-/).first()).toContainText('The beta is a week late');

  // After a reload: the header health, the milestone count and the chip on the issue.
  await page.reload();
  await expect(header(page)).toContainText('At risk');
  await page.goto(projectUrl);
  await expect(page.getByTestId(/^milestone-/)).toHaveCount(1);
  await expect(page.getByTestId(/^milestone-/)).toContainText('0 of 1 issues done');
  await page.goto('/teams/ENG?props=identifier,state,project');
  await expect(issueRow(page, 1).getByText('Apollo')).toBeVisible();

  await owner.context.close();
});

test("a guest who does not see the project's team gets 404, and the project is in no list", async ({
  browser,
  baseURL,
}) => {
  const owner = await person(browser, baseURL, 'owner', '/');
  const opsOnly = await createProjectAs(owner.context, baseURL, {
    name: 'Ops only',
    teamIds: [await teamIdOf('OPS')],
  });
  const withEng = await createProjectAs(owner.context, baseURL, {
    name: 'Shared with ENG',
    teamIds: [await teamIdOf('ENG')],
  });
  await owner.context.close();

  const guest = await person(browser, baseURL, 'guest', `/projects/${opsOnly}`);
  try {
    await expect(guest.page.getByText('This project is not available.')).toBeVisible();
    const answer = await guest.context.request.get(`/api/w/${workspaceId()}/projects/${opsOnly}`);
    expect(answer.status()).toBe(404);

    // The list has the project of the guest's own team, read-only, and not the other one.
    await guest.page.goto('/projects');
    await expect(guest.page.getByText('Shared with ENG')).toBeVisible();
    await expect(guest.page.getByText('Ops only')).toHaveCount(0);
    await expect(guest.page.getByRole('button', { name: 'New project' })).toHaveCount(0);
    await guest.page.goto(`/projects/${withEng}`);
    await expect(guest.page.getByRole('heading', { name: 'Shared with ENG' })).toBeVisible();
    await expect(guest.page.getByRole('button', { name: 'Edit project' })).toHaveCount(0);

    // A guest has no initiative screen: the address sends them home.
    await guest.page.goto('/initiatives');
    await expect(guest.page).toHaveURL(/\/$|\/teams\//);
    await expect(guest.page.getByRole('link', { name: 'Initiatives' })).toHaveCount(0);
  } finally {
    await guest.context.close();
  }
});

test('a second window sees an update after it gets focus', async ({ browser, baseURL }) => {
  const first = await person(browser, baseURL, 'owner', '/');
  const id = await createProjectAs(first.context, baseURL, {
    name: 'Shared window',
    teamIds: [await teamIdOf('ENG')],
  });
  const second = await person(browser, baseURL, 'member', `/projects/${id}?tab=updates`);
  try {
    await expect(second.page.getByRole('heading', { name: 'Shared window' })).toBeVisible();
    await expect(header(second.page)).toContainText('No update yet');

    await first.page.goto(`/projects/${id}?tab=updates`);
    await first.page.getByLabel('Health').selectOption('off_track');
    await first.page.getByLabel('What changed?').fill('Blocked on a vendor');
    await first.page.getByRole('button', { name: 'Post update' }).click();
    await expect(header(first.page)).toContainText('Off track');

    // The other window reads again when it gets focus.
    await second.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(header(second.page)).toContainText('Off track');
    await expect(second.page.getByText('Blocked on a vendor')).toBeVisible();
  } finally {
    await first.context.close();
    await second.context.close();
  }
});
