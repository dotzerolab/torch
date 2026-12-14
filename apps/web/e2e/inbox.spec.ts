import { type Browser, expect, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { openSessionAs } from './helpers/session.ts';
import { demoEmail } from './helpers/sign-in.ts';

// A handoff goes from the owner to a member; the member works it from the Inbox and the owner follows it. The web has no
// send screen in this change, so the owner's side of the send is the REST call, and the wait for the 60-second undo window
// is skipped by moving the release time into the past (the scheduler then releases it within seconds).
test.describe.configure({ mode: 'serial' });

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const TITLE = 'Quarterly numbers for the board';

async function open(browser: Browser, baseURL: string | undefined, role: 'owner' | 'member') {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  return { context, page: await context.newPage() };
}

async function memberId(role: 'member'): Promise<string> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const found = await db.pool.query<{ id: string }>(
      'select id from member where workspace_id = $1 and email = $2',
      [workspaceId(), demoEmail(role)],
    );
    return (found.rows[0] as { id: string }).id;
  } finally {
    await db.close();
  }
}

/** Waits until the scheduler has released the handoff: the Inbox of the recipient reads it only from then on. */
async function released(title: string) {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await expect
      .poll(
        async () =>
          (
            await db.pool.query(
              'select 1 from handoff where workspace_id = $1 and title = $2 and released_at is not null',
              [workspaceId(), title],
            )
          ).rowCount,
        { timeout: 30_000 },
      )
      .toBe(1);
  } finally {
    await db.close();
  }
}

async function releaseNow(title: string) {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query(
      `update handoff set release_at = now() - interval '1 second'
        where workspace_id = $1 and title = $2 and released_at is null`,
      [workspaceId(), title],
    );
  } finally {
    await db.close();
  }
}

test.afterAll(async () => {
  // Leave the demo workspace as the other specs expect it: no handoff of this spec (its rows go with it).
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query('delete from handoff where workspace_id = $1 and title = $2', [
      workspaceId(),
      TITLE,
    ]);
  } finally {
    await db.close();
  }
});

test('a member opens a handoff from the Inbox, works it and the sender sees it done', async ({
  browser,
  baseURL,
}) => {
  const owner = await open(browser, baseURL, 'owner');
  const sent = await owner.page.request.post(`/api/w/${workspaceId()}/handoffs`, {
    headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL as string },
    data: {
      title: TITLE,
      body: 'Please check the **totals** first.',
      message: 'Needed before Friday',
      recipientIds: [await memberId('member')],
    },
  });
  expect(sent.status()).toBe(201);
  await releaseNow(TITLE);
  await released(TITLE);

  const member = await open(browser, baseURL, 'member');
  await member.page.goto('/');
  const badge = member.page.getByTestId('nav-inbox').locator('.sidebar__count');
  await expect(badge).toHaveText(/\d+/, { timeout: 30_000 });
  await member.page.getByTestId('nav-inbox').click();
  await expect(member.page).toHaveURL(/\/inbox$/);
  const row = member.page.getByTestId('inbox-row').filter({ hasText: TITLE });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText('New');

  // The keyboard works the list: j and k move, Enter opens.
  await member.page.keyboard.press('j');
  await member.page.keyboard.press('k');
  await row.getByRole('button').first().focus();
  await member.page.keyboard.press('Enter');
  await expect(member.page).toHaveURL(/\/inbox\/handoffs\/[0-9a-f-]{36}$/);
  await expect(member.page.getByRole('heading', { name: TITLE })).toBeVisible();
  await expect(member.page.locator('.md strong')).toHaveText('totals');
  await expect(member.page.getByText('Needed before Friday')).toBeVisible();

  // Opening marked it opened, so nothing about it is unread any more.
  await member.page.keyboard.press('Escape');
  await expect(member.page).toHaveURL(/\/inbox$/);
  await expect(row).toContainText('Opened');

  await row.getByRole('button').first().click();
  await member.page.getByRole('button', { name: 'Mark done' }).click();
  await expect(member.page.getByRole('button', { name: 'Reopen' })).toBeVisible();

  // The sender follows it.
  await owner.page.goto(`/inbox/handoffs/${(await member.page.url()).split('/').pop()}`);
  const table = owner.page.getByRole('table', { name: 'Recipients' });
  await expect(table).toBeVisible();
  await expect(table).toContainText('Done');

  await owner.context.close();
  await member.context.close();
});
