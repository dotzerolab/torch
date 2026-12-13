// The triage queue, end to end: an admin turns it on for a team, a guest reports an issue and it lands in the queue, a
// member works it with the keyboard alone (accept, decline with a comment, mark a duplicate), the history names the guest as
// the creator and the member as the actor, and a guest has no queue to open.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';
import type { DemoRole } from './helpers/sign-in.ts';

test.describe.configure({ mode: 'serial' });

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;

async function query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    return (await db.pool.query<T>(sql, params)).rows;
  } finally {
    await db.close();
  }
}

/** The demo team ENG goes back to triage off, with the issues the spec made removed. */
async function cleanUp() {
  await restoreDemoIssuesNow();
  await query(`update team set triage_enabled = false where workspace_id = $1 and key = 'ENG'`, [
    workspaceId(),
  ]);
}
test.beforeEach(cleanUp);
test.afterAll(cleanUp);

async function person(browser: Browser, baseURL: string | undefined, role: DemoRole, path = '/') {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

const engTeamId = async () =>
  (
    await query<{ id: string }>(`select id from team where workspace_id = $1 and key = 'ENG'`, [
      workspaceId(),
    ])
  )[0]?.id as string;

/** The admin turns the queue on through the settings route, as the team settings screen does. */
async function turnTriageOn(browser: Browser, baseURL: string | undefined) {
  const admin = await person(browser, baseURL, 'admin');
  try {
    const answer = await admin.context.request.patch(
      `/api/w/${workspaceId()}/teams/${await engTeamId()}/settings`,
      { data: { triageEnabled: true }, headers: { origin: baseURL ?? '' } },
    );
    expect(answer.status()).toBe(200);
  } finally {
    await admin.context.close();
  }
}

/** The state type and the state name of ENG-`number`, as the database holds them. */
async function stateOf(number: number) {
  const [row] = await query<{ type: string; name: string }>(
    `select s.type::text as type, s.name from issue i
       join team t on t.id = i.team_id
       join workflow_state s on s.id = i.state_id
      where i.workspace_id = $1 and t.key = 'ENG' and i.number = $2`,
    [workspaceId(), number],
  );
  return row;
}

/** A guest reports an issue through the screen, and it is the next number of ENG. */
async function guestReports(browser: Browser, baseURL: string | undefined, title: string) {
  const guest = await person(browser, baseURL, 'guest', '/teams/ENG');
  try {
    await guest.page.getByTestId('create-issue').click();
    const dialog = guest.page.getByRole('dialog', { name: 'New issue in Engineering' });
    await dialog.getByRole('textbox', { name: 'Title' }).fill(title);
    await dialog.getByRole('button', { name: 'Create issue' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(issueTitle(guest.page, 51)).toHaveText(title, { timeout: 15_000 });
  } finally {
    await guest.context.close();
  }
}

/** Another report, through the API as the guest (the screen path is the first test's job). */
async function guestReportsByApi(browser: Browser, baseURL: string | undefined, title: string) {
  const guest = await person(browser, baseURL, 'guest');
  try {
    const answer = await guest.context.request.post(`/api/w/${workspaceId()}/issues`, {
      data: { teamId: await engTeamId(), title },
      headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' },
    });
    expect(answer.status()).toBe(201);
    return ((await answer.json()) as { issue: { number: number } }).issue.number;
  } finally {
    await guest.context.close();
  }
}

const sidebarTriage = (page: Page) => page.getByRole('link', { name: /^Triage/ });

test('the admin turns triage on, a guest reports an issue, a member accepts it by keyboard and the history names both', async ({
  browser,
  baseURL,
}) => {
  await turnTriageOn(browser, baseURL);
  await guestReports(browser, baseURL, 'The export button does nothing');
  expect((await stateOf(51))?.type).toBe('triage');

  const member = await person(browser, baseURL, 'member', '/teams/ENG/triage');
  try {
    const { page } = member;
    await expect(page.getByRole('heading', { name: 'Engineering · Triage' })).toBeVisible();
    await expect(page.getByTestId('triage-title-' + (await issueId(51)))).toHaveText(
      'The export button does nothing',
    );
    await expect(page.getByText('Reported by Guest Example')).toBeVisible();
    await expect(sidebarTriage(page)).toContainText('1');

    // From the keyboard alone: a accepts the current issue, the row leaves, the queue is empty.
    await page.keyboard.press('a');
    await expect(page.getByText('Nothing to triage')).toBeVisible();
    await expect(page.getByTestId('triage-announcement')).toHaveText('ENG-51 accepted.');
    await expect.poll(async () => (await stateOf(51))?.type).toBe('unstarted');
    await expect(sidebarTriage(page)).not.toContainText('1');

    // The history: the guest made it, the member moved it out of triage.
    await page.goto('/issues/ENG-51');
    const history = page.getByTestId('activity-row');
    await expect(history.first()).toContainText('Guest Example created the issue');
    await expect(history.filter({ hasText: 'Member Example' })).toContainText(
      /changed .* from Triage to Todo/,
    );
  } finally {
    await member.context.close();
  }
});

test('a member declines with a comment and marks a duplicate, both from the keyboard', async ({
  browser,
  baseURL,
}) => {
  await turnTriageOn(browser, baseURL);
  const first = await guestReportsByApi(browser, baseURL, 'Reported twice');
  const second = await guestReportsByApi(browser, baseURL, 'Not something we do');

  const member = await person(browser, baseURL, 'member', '/teams/ENG/triage');
  try {
    const { page } = member;
    await expect(page.getByText('2 issues waiting')).toBeVisible();

    // The oldest first: `Reported twice` is a duplicate of ENG-1, found by its number.
    await page.keyboard.press('m');
    const picker = page.getByRole('dialog', { name: `Mark ENG-${first} as a duplicate of…` });
    await picker.getByRole('searchbox').fill('ENG-1');
    await picker.getByRole('searchbox').press('Enter');
    await expect(page.getByTestId('triage-announcement')).toHaveText(
      `ENG-${first} marked as a duplicate.`,
    );

    // The next one is declined with a comment for the reporter.
    await page.keyboard.press('d');
    const dialog = page.getByRole('dialog', { name: `Decline ENG-${second}` });
    await dialog.getByRole('textbox').fill('We do not plan to do this.');
    await dialog.getByRole('textbox').press('Control+Enter');
    await expect(page.getByText('Nothing to triage')).toBeVisible();

    await expect.poll(async () => (await stateOf(first))?.type).toBe('canceled');
    await expect.poll(async () => (await stateOf(second))?.type).toBe('canceled');
    const comments = await query<{ body: string }>(
      `select c.body from comment c join issue i on i.id = c.issue_id
        where i.workspace_id = $1 and i.number = $2`,
      [workspaceId(), second],
    );
    expect(comments.map((row) => row.body)).toEqual(['We do not plan to do this.']);

    await page.goto(`/issues/ENG-${first}`);
    await expect(page.getByTestId('relation-duplicate')).toContainText('ENG-1');
  } finally {
    await member.context.close();
  }
});

test('a guest has no queue: the address sends them home and the sidebar has no entry', async ({
  browser,
  baseURL,
}) => {
  await turnTriageOn(browser, baseURL);

  const guest = await person(browser, baseURL, 'guest', '/teams/ENG/triage');
  try {
    await expect(guest.page).not.toHaveURL(/\/triage/);
    await expect(sidebarTriage(guest.page)).toHaveCount(0);
  } finally {
    await guest.context.close();
  }
});

async function issueId(number: number) {
  const [row] = await query<{ id: string }>(
    `select i.id from issue i join team t on t.id = i.team_id
      where i.workspace_id = $1 and t.key = 'ENG' and i.number = $2`,
    [workspaceId(), number],
  );
  return row?.id as string;
}
