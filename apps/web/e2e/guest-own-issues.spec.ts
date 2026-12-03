// A guest edits only the issues they created: the screens offer nothing else, the server refuses the rest. The demo
// workspace's issues were made by its owner, so to a guest they are somebody else's; the issues a spec makes are
// numbered after the seeded ones and are removed again.
import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow, restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { storedWriteCount } from './helpers/device-store.ts';
import { issueRow, issueTitle, issueTitleInput, revealIssue } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';
import { type DemoRole, demoEmail } from './helpers/sign-in.ts';

test.describe.configure({ mode: 'serial' });

// Each test starts from the seeded issues (the first one a spec makes is number 51), and the demo roles are put back.
// The comments and the follow the guest leaves on the seeded ENG-3 go too: the issue pages of other specs read that
// issue, and a page with one more comment is a different page.
async function cleanUp() {
  await restoreDemoIssuesNow();
  const guest = `(select id from member where workspace_id = $1 and email = 'guest@example.test')`;
  const eng3 = `(select i.id from issue i join team t on t.id = i.team_id
                  where i.workspace_id = $1 and t.key = 'ENG' and i.number = 3)`;
  const comments = `(select id from comment where issue_id = ${eng3} and author_id = ${guest})`;
  await query(`delete from comment_edit where comment_id in ${comments}`, [workspaceId()]);
  await query(`delete from comment where id in ${comments}`, [workspaceId()]);
  await query(`delete from issue_subscriber where issue_id = ${eng3} and member_id = ${guest}`, [
    workspaceId(),
  ]);
}
test.beforeEach(cleanUp);
test.afterAll(async () => {
  await restoreDemoLayoutNow();
  await cleanUp();
});

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const ISSUE_WRITE = '**/api/w/*/issues/*';
// What another person's page waits for: the server bumps the issue, the shape says so, the snapshot is read again.
const PROPAGATION = { timeout: 20_000 };

async function person(browser: Browser, baseURL: string | undefined, role: DemoRole, path = '/') {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

/** One query of the demo database: what the specs read back to see that a refusal changed nothing. */
async function query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    return (await db.pool.query<T>(sql, params)).rows;
  } finally {
    await db.close();
  }
}

const memberIdOf = async (role: DemoRole) =>
  (
    await query<{ id: string }>('select id from member where workspace_id = $1 and email = $2', [
      workspaceId(),
      demoEmail(role),
    ])
  )[0]?.id as string;

async function engIds(number: number) {
  const [row] = await query<{ id: string; team_id: string }>(
    `select i.id, i.team_id from issue i join team t on t.id = i.team_id
      where i.workspace_id = $1 and t.key = 'ENG' and i.number = $2`,
    [workspaceId(), number],
  );
  if (!row) throw new Error(`no ENG-${number}`);
  return { id: row.id, teamId: row.team_id };
}

/** The issue as the database holds it, with how many join rows hang on it. */
async function snapshot(id: string) {
  const [row] = await query<{
    title: string;
    state_id: string;
    archived_at: string | null;
    relations: string;
    links: string;
    subscribers: string;
  }>(
    `select i.title, i.state_id, i.archived_at,
            (select count(*) from issue_relation r where r.issue_id = i.id or r.related_issue_id = i.id) as relations,
            (select count(*) from issue_link l where l.issue_id = i.id) as links,
            (select count(*) from issue_subscriber s where s.issue_id = i.id) as subscribers
       from issue i where i.id = $1`,
    [id],
  );
  return row;
}

/** A call to the API from the page itself: its cookie, its origin, as the app makes it. */
function api(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const response = await fetch(path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, json: (await response.json().catch(() => null)) as never };
    },
    { method, path, body },
  );
}
const apiPath = (suffix: string) => `/api/w/${workspaceId()}${suffix}`;

/** An issue made through the API by whoever owns the page: the number it got and its id. */
async function makeIssue(page: Page, teamId: string, title: string) {
  const made = await api(page, 'POST', apiPath('/issues'), { teamId, title });
  expect(made.status).toBe(201);
  const issue = (made.json as { issue: { id: string; number: number } }).issue;
  return { id: issue.id, number: issue.number };
}

/**
 * Renames an issue from the keyboard like `renameIssue`, and tries again when the list is rebuilt under it: after a
 * person's role changes, their shapes start over and the rows are drawn again, so a row can leave the page between
 * the key and the field.
 */
async function renameThroughResync(page: Page, n: number, title: string) {
  await expect(async () => {
    await revealIssue(page, n);
    await issueRow(page, n).focus({ timeout: 2_000 });
    await page.keyboard.press('F2');
    const input = issueTitleInput(page, n);
    await expect(input).toBeFocused({ timeout: 2_000 });
    await input.fill(title, { timeout: 2_000 });
    await input.press('Enter', { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

const chooseLayout = async (page: Page, layout: 'List' | 'Board') => {
  await page.getByRole('button', { name: 'Display' }).click();
  await page.getByRole('radio', { name: layout }).click();
  await page.keyboard.press('Escape');
};

const peek = (page: Page) => page.getByTestId('issue-peek');

/** The row or card has nothing to press: a value is text, not a control. */
async function expectNothingToPress(row: Locator) {
  await expect(row).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
}

test('a guest creates an issue and edits it', async ({ browser, baseURL }) => {
  const { context, page } = await person(browser, baseURL, 'guest');
  try {
    await expect(issueTitle(page, 1)).toBeVisible();

    await page.getByTestId('create-issue').click();
    const dialog = page.getByRole('dialog', { name: 'New issue in Engineering' });
    await dialog.getByRole('textbox', { name: 'Title' }).fill('Made by a guest');
    await dialog.getByRole('button', { name: 'Create issue' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(issueTitle(page, 51)).toHaveText('Made by a guest', { timeout: 15_000 });

    // The guest edits it in the peek: a new title and a new state.
    await issueRow(page, 51).click();
    const title = peek(page).getByRole('textbox', { name: /Title of ENG-51/ });
    await title.fill('Edited by the guest');
    await title.press('Enter');
    await peek(page).getByRole('button', { name: 'State', exact: true }).click();
    await page.getByRole('option', { name: /^In Progress/ }).click();
    await expect(peek(page).getByRole('button', { name: 'State', exact: true })).toContainText(
      'In Progress',
    );

    // Both are the server's: the page of the issue, loaded again, shows them.
    await expect
      .poll(async () => (await snapshot((await engIds(51)).id))?.title)
      .toBe('Edited by the guest');
    await page.goto('/issues/ENG-51');
    await expect(page.getByRole('textbox', { name: /Title of ENG-51/ })).toHaveValue(
      'Edited by the guest',
    );
    await expect(page.getByRole('button', { name: 'State', exact: true })).toContainText(
      'In Progress',
    );
  } finally {
    await context.close();
  }
});

test('a guest cannot change an issue a member created, from the screen', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const { context, page } = await person(browser, baseURL, 'guest');
  try {
    await expect(issueTitle(page, 1)).toBeVisible();
    // The guest has one issue of their own next to the seeded ones, so there is something to select.
    const { teamId } = await engIds(3);
    await makeIssue(page, teamId, 'Guest issue for the list');
    await page.reload();
    await expect(issueTitle(page, 51)).toBeVisible({ timeout: 15_000 });

    // The guest's own row (at the top of the list) has all of them.
    await expect(issueRow(page, 51).getByRole('button', { name: 'Priority' })).toBeVisible();
    await expect(issueRow(page, 51).getByRole('button', { name: /^Move/ })).toBeVisible();

    // The row of an issue the owner made: no picker, no drag handle, F2 renames nothing.
    const foreign = issueRow(page, 3);
    await revealIssue(page, 3);
    await expectNothingToPress(foreign);
    await foreign.focus();
    await page.keyboard.press('F2');
    await expect(issueTitleInput(page, 3)).toHaveCount(0);
    await page.keyboard.press('p');
    await expect(page.getByRole('listbox')).toHaveCount(0);

    // The peek of the other person's issue: title and description are text, there is no editor and no picker.
    await revealIssue(page, 3);
    await foreign.click();
    await expect(peek(page)).toBeVisible();
    await expect(peek(page).getByRole('textbox', { name: /Title of ENG-3/ })).toHaveCount(0);
    await expect(peek(page).getByTestId('issue-title-text')).toHaveText('ENG issue 3');
    await expect(peek(page).getByRole('button', { name: 'Priority', exact: true })).toHaveCount(0);
    // The seeded issue has no description: there is nothing to type in, and no button that offers it.
    await expect(peek(page).getByRole('button', { name: 'Add a description…' })).toHaveCount(0);
    await expect(peek(page).getByRole('textbox', { name: 'Description' })).toHaveCount(0);
    // What a guest may still do there: write a comment.
    await expect(peek(page).getByRole('button', { name: 'Add a comment…' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Select-all of the section holds only the guest's own issue (the seeded backlog issues are the owner's).
    // Only the section that holds it has a checkbox that can be used: the others hold nothing the guest may change.
    await page.locator('.issue-list').evaluate((list) => list.scrollTo({ top: 0 }));
    await expect(issueTitle(page, 51)).toBeVisible();
    const enabledChecks = page.locator('input.issue-section__check:not([disabled])');
    await expect(enabledChecks).toHaveCount(1);
    await enabledChecks.check({ timeout: 5_000 });
    await expect(page.getByText('1 selected')).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection' }).click();

    // The board: the card of somebody else's issue cannot be dragged, and after a reload nothing moved.
    const before = await snapshot((await engIds(3)).id);
    await chooseLayout(page, 'Board');
    const card = issueRow(page, 3);
    await expect(card).toBeVisible();
    await expectNothingToPress(card);
    const target = page.locator('[data-testid^="column-"]').last();
    await card.dragTo(target, { force: true });
    await page.reload();
    await expect(issueRow(page, 3)).toBeVisible();
    expect(await snapshot((await engIds(3)).id)).toEqual(before);
  } finally {
    await context.close();
  }
});

test('a guest cannot change an issue a member created, through the API', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await person(browser, baseURL, 'guest');
  try {
    await expect(issueTitle(page, 1)).toBeVisible();
    const foreign = await engIds(3);
    const own = await makeIssue(page, foreign.teamId, 'Guest issue for the API');
    const member = await memberIdOf('member');
    const before = await snapshot(foreign.id);

    // On the issue the owner made: every write is 403 `forbidden`, and the issue is as it was.
    const refused = [
      await api(page, 'PATCH', apiPath(`/issues/${foreign.id}`), { title: 'Taken' }),
      await api(page, 'POST', apiPath(`/issues/${foreign.id}/relations`), {
        relatedIssueId: own.id,
        type: 'related',
      }),
      await api(page, 'PUT', apiPath(`/issues/${foreign.id}/subscribers/${member}`)),
      await api(page, 'POST', apiPath(`/issues/${foreign.id}/archive`)),
    ];
    for (const answer of refused) {
      expect(answer.status).toBe(403);
      expect((answer.json as { error: string }).error).toBe('forbidden');
    }
    expect(await snapshot(foreign.id)).toEqual(before);

    // The same writes on the guest's own issue go through. The relation points at the other person's issue: a guest
    // may relate their own issue to any issue they can see.
    expect((await api(page, 'PATCH', apiPath(`/issues/${own.id}`), { title: 'Own' })).status).toBe(
      200,
    );
    expect(
      (
        await api(page, 'POST', apiPath(`/issues/${own.id}/relations`), {
          relatedIssueId: foreign.id,
          type: 'related',
        })
      ).status,
    ).toBe(201);
    expect(
      (await api(page, 'PUT', apiPath(`/issues/${own.id}/subscribers/${member}`))).status,
    ).toBe(200);
    expect((await api(page, 'POST', apiPath(`/issues/${own.id}/archive`))).status).toBe(200);
    expect((await api(page, 'POST', apiPath(`/issues/${own.id}/unarchive`))).status).toBe(200);

    // What a guest keeps: reading, creating, commenting, the templates of their team.
    expect((await api(page, 'GET', apiPath('/issues'))).status).toBe(200);
    expect(
      (await api(page, 'POST', apiPath('/issues'), { teamId: foreign.teamId, title: 'Another' }))
        .status,
    ).toBe(201);
    expect(
      (
        await api(page, 'POST', apiPath(`/issues/${foreign.id}/comments`), {
          body: 'A guest comment',
        })
      ).status,
    ).toBe(201);
    expect((await api(page, 'GET', apiPath(`/templates?teamId=${foreign.teamId}`))).status).toBe(
      200,
    );
    // Following oneself is open on the issue of somebody else.
    expect(
      (
        await api(
          page,
          'PUT',
          apiPath(`/issues/${foreign.id}/subscribers/${await memberIdOf('guest')}`),
        )
      ).status,
    ).toBe(200);
  } finally {
    await context.close();
  }
});

test('a guest comments and the member sees it', async ({ browser, baseURL }) => {
  const guest = await person(browser, baseURL, 'guest', '/issues/ENG-3');
  const member = await person(browser, baseURL, 'member', '/issues/ENG-3');
  try {
    const text = `Guest comment ${crypto.randomUUID().slice(0, 8)}`;
    const composer = guest.page.getByRole('textbox', { name: 'Write a comment' });
    await expect(composer).toBeEnabled();
    await composer.fill(text);
    await guest.page.keyboard.press('Control+Enter');
    await expect(guest.page.getByText(text)).toBeVisible();

    await expect(member.page.getByText(text)).toBeVisible(PROPAGATION);
  } finally {
    await guest.context.close();
    await member.context.close();
  }
});

test('a member made a guest keeps editing what they created, and a queued edit of somebody else’s issue is dropped with a message', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const member = await person(browser, baseURL, 'member');
  const admin = await person(browser, baseURL, 'admin');
  const context: BrowserContext = member.context;
  try {
    await expect(issueTitle(member.page, 1)).toBeVisible();
    const { teamId } = await engIds(7);
    // The member makes an issue; then an admin makes the member a guest. The open page keeps what it was offered.
    const own = await makeIssue(member.page, teamId, 'Made as a member');
    await expect(issueTitle(member.page, own.number)).toBeVisible({ timeout: 15_000 });
    const role = await api(admin.page, 'PATCH', apiPath(`/members/${await memberIdOf('member')}`), {
      role: 'guest',
    });
    expect(role.status).toBe(200);

    // The issue they created is still theirs to edit.
    await renameThroughResync(member.page, own.number, 'Still mine');
    await expect
      .poll(async () => (await snapshot(own.id))?.title, { timeout: 15_000 })
      .toBe('Still mine');

    // Offline, they queue one edit on their own issue and one on an issue the owner created.
    await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
    await renameThroughResync(member.page, own.number, 'Edited offline');
    await renameThroughResync(member.page, 7, 'Not theirs to change');
    await expect(member.page.getByTestId('offline-banner')).toContainText('2');
    await expect.poll(() => storedWriteCount(member.page, workspaceId())).toBe(2);

    // Back online: their own edit is saved, the other is answered 403, dropped once and told, and the queue empties.
    const owners = await snapshot((await engIds(7)).id);
    await context.unroute(ISSUE_WRITE);
    await expect(
      member.page.getByText('A change was not saved: You can edit only the issues you created.'),
    ).toBeVisible({ timeout: 15_000 });
    await expect(member.page.getByTestId('offline-banner')).toHaveCount(0, { timeout: 15_000 });
    await expect
      .poll(async () => (await snapshot(own.id))?.title, { timeout: 15_000 })
      .toBe('Edited offline');
    // The owner's issue is unchanged.
    expect(await snapshot((await engIds(7)).id)).toEqual(owners);
    expect(owners?.title).toBe('ENG issue 7');
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    await restoreDemoLayoutNow();
    await member.context.close();
    await admin.context.close();
  }
});
