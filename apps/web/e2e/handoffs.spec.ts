import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { readZip } from '../src/test/zip.ts';
import { restoreDemoIssuesNow, restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { clearMailbox } from './helpers/mailpit.ts';
import { openSessionAs } from './helpers/session.ts';
import { demoEmail } from './helpers/sign-in.ts';

// The exit test of the handoffs: send -> take -> working -> done -> report, with the real 60-second window (the spec takes
// about 65 seconds longer than the others on purpose: nothing here moves the release time). Five people of the demo
// workspace: the owner (A) sends to the member (B); the outsider (C, a member of no team) and the admin (D) are not
// parties; a service token stands for an integrator.
test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);

const root = fileURLToPath(new URL('../../..', import.meta.url));
const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;

const STAMP = Date.now().toString(36);
const TITLE_PREFIX = 'ENG-1 ENG issue 1';
const TITLE = `${TITLE_PREFIX} handoff ${STAMP}`;
const BODY_MARK = `bodymark-${STAMP}-zebra`;
const MESSAGE = `message-${STAMP} please take this`;
const PROJECT = 'exit-e2e';
const FILES: Record<string, string> = {
  'exit-folder/readme.txt': 'readme content',
  'exit-folder/src/a.txt': 'alpha content',
  'exit-folder/src/deep/b.txt': 'bravo content',
};
const FILE_WORDS = ['readme.txt', 'a.txt', 'b.txt', 'exit-folder'];

let folder = '';
let sentAt = 0;
const people: Record<string, { context: BrowserContext; page: Page }> = {};

async function open(
  browser: Browser,
  baseURL: string | undefined,
  role: 'owner' | 'member' | 'admin' | 'outsider',
) {
  const context = await browser.newContext({ baseURL, acceptDownloads: true });
  // The Blob download is the one under test: no native save dialog in a headless browser.
  await context.addInitScript(() => {
    Reflect.deleteProperty(window, 'showSaveFilePicker');
  });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  people[role] = { context, page };
  return page;
}

type MailSummary = { ID: string; Subject: string; From: { Name: string } };
const mailpit = () => (process.env.MAILPIT_API_URL as string).replace(/\/+$/, '');

async function mailsTo(email: string): Promise<{ subject: string; from: string; text: string }[]> {
  const found = (await (
    await fetch(`${mailpit()}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)
  ).json()) as { messages: MailSummary[] };
  return Promise.all(
    found.messages.map(async (summary) => {
      const full = (await (await fetch(`${mailpit()}/api/v1/message/${summary.ID}`)).json()) as {
        Text: string;
      };
      return { subject: summary.Subject, from: summary.From?.Name ?? '', text: full.Text };
    }),
  );
}

const api = (page: Page, path: string) => page.request.get(`/api/w/${workspaceId()}${path}`);

/** An issue of ENG made now, so the event feed has something of its own to show whatever ran before this spec. */
async function createIssueEvent(page: Page, baseURL: string | undefined): Promise<void> {
  const db = createDb(process.env.DATABASE_URL as string);
  let teamId: string | undefined;
  try {
    const found = await db.pool.query<{ id: string }>(
      `select id from team where workspace_id = $1 and key = 'ENG'`,
      [workspaceId()],
    );
    teamId = found.rows[0]?.id;
  } finally {
    await db.close();
  }
  const made = await page.request.post(`/api/w/${workspaceId()}/issues`, {
    data: { teamId, title: `Feed entry ${STAMP}` },
    headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' },
  });
  expect(made.status()).toBe(201);
}

async function reportTotals(page: Page): Promise<{ sent: number; done: number }> {
  const answer = (await (await api(page, '/handoff-report?period=this_week')).json()) as {
    report: { totals: { sent: number; done: number } };
  };
  return answer.report.totals;
}

async function seesNothingOf(page: Page, includeTeamLoadTitle: boolean) {
  for (const path of ['/inbox', '/inbox/sent']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: /Sent|Inbox/ }).first()).toBeVisible();
    await page.waitForTimeout(800);
    expect((await page.locator('main').textContent()) ?? '').not.toContain(TITLE);
  }
  await page.goto('/team-load');
  await expect(page.getByRole('heading', { name: 'Team load' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'People and their open handoffs' })).toBeVisible();
  const text = (await page.locator('main').textContent()) ?? '';
  // The load shows the title (and only the title) to a member who is not a guest, once the handoff is released.
  if (includeTeamLoadTitle) expect(text).toContain(TITLE);
  else expect(text).not.toContain(TITLE);
  for (const word of [BODY_MARK, MESSAGE, ...FILE_WORDS]) expect(text).not.toContain(word);
  const search = await api(page, `/search?q=${encodeURIComponent(BODY_MARK)}`);
  expect(JSON.stringify(await search.json())).not.toContain(BODY_MARK);
}

test.beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'handoff-e2e-'));
  for (const [path, content] of Object.entries(FILES)) {
    const target = join(folder, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
});

test.afterAll(async () => {
  for (const { context } of Object.values(people)) await context.close();
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    await db.pool.query('delete from handoff where workspace_id = $1 and title = $2', [
      workspaceId(),
      TITLE,
    ]);
  } finally {
    await db.close();
  }
  // Puts the demo workspace back as the other specs expect it: this also removes the service account and the issue
  // made below.
  await restoreDemoIssuesNow();
  await restoreDemoLayoutNow();
  rmSync(folder, { recursive: true, force: true });
});

test('send -> take -> working -> done -> report', async ({ browser, baseURL }) => {
  const a = await open(browser, baseURL, 'owner');
  const b = await open(browser, baseURL, 'member');
  const c = await open(browser, baseURL, 'outsider');
  const d = await open(browser, baseURL, 'admin');
  await clearMailbox(demoEmail('member'));
  await a.goto('/');
  const before = await reportTotals(a);

  // (2) A opens "Hand off…" from an issue, adds a folder of 3 files (one nested), a message and a project tag, sends to B.
  await a.goto('/issues/ENG-1');
  // The issue's own menu is the first one on the page (each comment has one too).
  await a.getByRole('button', { name: 'More actions' }).first().click();
  await a.getByRole('menuitem', { name: 'Hand off…' }).click();
  await expect(a).toHaveURL(/\/inbox\/new\?issue=ENG-1$/);
  const title = a.getByRole('textbox', { name: 'Title' });
  await expect(title).toHaveValue(TITLE_PREFIX, { timeout: 30_000 });
  const body = a.getByRole('textbox', { name: 'Text' });
  await expect(body).toHaveValue(/\/issues\/ENG-1/);
  await title.fill(TITLE);
  await body.fill(`${await body.inputValue()}\n\n${BODY_MARK}`);
  await a.getByRole('checkbox', { name: 'Member Example' }).check();
  await a.getByRole('textbox', { name: /Message/ }).fill(MESSAGE);
  await a.getByRole('textbox', { name: /Project tag/ }).fill(PROJECT);
  await a.getByTestId('upload-folder').setInputFiles(join(folder, 'exit-folder'));
  await expect(a.getByText('Uploaded')).toHaveCount(3, { timeout: 60_000 });
  await expect(a.getByRole('list', { name: 'Files to send' })).toContainText(
    'exit-folder/src/deep/b.txt',
  );
  const send = a.getByRole('button', { name: 'Send' });
  await expect(send).toBeEnabled();
  await send.click();
  sentAt = Date.now();

  // (3) A sees the Undo toast; C and D see the handoff nowhere.
  await expect(a).toHaveURL(/\/inbox\/sent$/);
  await expect(a.getByRole('status').filter({ hasText: 'Sent to 1 person.' })).toBeVisible();
  await expect(a.getByRole('button', { name: /Undo send \(\d+ s\)/ }).first()).toBeVisible();
  await expect(a.getByRole('article', { name: TITLE })).toContainText('Not delivered yet');
  await seesNothingOf(c, false);
  await seesNothingOf(d, false);

  // (4) The real window: B sees nothing until it has passed, and then the handoff arrives.
  await b.goto('/inbox');
  const row = b.getByTestId('inbox-row').filter({ hasText: TITLE });
  await expect(async () => {
    await b.reload();
    await expect(row).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 120_000, intervals: [3_000] });
  expect(Date.now() - sentAt).toBeGreaterThanOrEqual(55_000);

  // (5) B: the Inbox row and the unread count, one email with the brand sender, the title and the message and nothing else,
  // one in-app notification.
  await expect(b.getByTestId('nav-inbox').locator('.sidebar__count')).toHaveText(/\d+/);
  await expect(row).toContainText('New');
  const brand = (await (await b.request.get('/api/brand')).json()) as { emailSenderName: string };
  await expect
    .poll(async () => (await mailsTo(demoEmail('member'))).length, { timeout: 60_000 })
    .toBeGreaterThanOrEqual(1);
  const received = (await mailsTo(demoEmail('member'))).filter((mail) =>
    mail.subject.includes('sent you a handoff'),
  );
  expect(received).toHaveLength(1);
  const mail = received[0] as { subject: string; from: string; text: string };
  // The two e2e stacks share one database and each runs the email worker, so the mail may leave from either: the sender
  // is the brand sender of one of them, never the person's own name or address.
  const acme = JSON.parse(
    readFileSync(fileURLToPath(new URL('./fixtures/brand.acme.json', import.meta.url)), 'utf8'),
  ) as { emailSenderName: string };
  expect([brand.emailSenderName, acme.emailSenderName]).toContain(mail.from);
  expect(mail.from).not.toContain('Owner Example');
  expect(mail.subject).toContain(TITLE);
  expect(mail.text).toContain(TITLE);
  expect(mail.text).toContain(MESSAGE);
  for (const word of [BODY_MARK, ...FILE_WORDS]) {
    expect(mail.text).not.toContain(word);
    expect(mail.subject).not.toContain(word);
  }
  const unread = (await (await api(b, '/notifications?unreadOnly=true')).json()) as {
    notifications: { kind: string; handoff: { title: string } | null }[];
  };
  expect(
    unread.notifications.filter((n) => n.kind === 'handoff_received' && n.handoff?.title === TITLE),
  ).toHaveLength(1);
  // C and D still see no body and no files; the title shows in the team load (a member who is not a guest).
  await seesNothingOf(c, true);
  await seesNothingOf(d, true);

  // (6) B opens it (opened), downloads everything as a zip, starts working.
  await row.getByRole('button').first().click();
  await expect(b.getByRole('heading', { name: TITLE })).toBeVisible();
  await expect(b.getByRole('region', { name: 'Files' })).toContainText(
    'exit-folder/src/deep/b.txt',
  );
  const [download] = await Promise.all([
    b.waitForEvent('download'),
    b.getByRole('button', { name: 'Download all as a zip' }).click(),
  ]);
  const zip = readZip(new Uint8Array(readFileSync(await download.path())));
  expect(zip.map((entry) => entry.name).sort()).toEqual(Object.keys(FILES).sort());
  for (const entry of zip) {
    expect(new TextDecoder().decode(entry.bytes)).toBe(FILES[entry.name]);
  }
  await expect(b.getByText('Downloaded.')).toBeVisible();
  await b.getByRole('button', { name: 'Start working' }).click();
  await expect(b.getByRole('button', { name: 'Mark done' })).toBeVisible();

  // (8) A nudges B while B is working: B gets a notification and an email; a second nudge in the hour is refused.
  await a.goto('/inbox/sent');
  const card = a.getByRole('article', { name: TITLE });
  await expect(card).toContainText('Working');
  await card.getByRole('button', { name: 'Nudge Member Example' }).click();
  await expect(a.getByText('Nudged Member Example.')).toBeVisible();
  await expect
    .poll(
      async () =>
        (
          (await (await api(b, '/notifications?unreadOnly=true')).json()) as {
            notifications: { kind: string }[];
          }
        ).notifications.filter((n) => n.kind === 'handoff_nudged').length,
      { timeout: 30_000 },
    )
    .toBe(1);
  await expect
    .poll(async () => (await mailsTo(demoEmail('member'))).length, { timeout: 60_000 })
    .toBe(2);
  await card.getByRole('button', { name: 'Nudge Member Example' }).click();
  await expect(a.getByText(/You can nudge again in \d+ minutes\./)).toBeVisible();

  // (6 end, 7) B marks it done; A gets a "done" notification.
  await b.getByRole('button', { name: 'Mark done' }).click();
  await expect(b.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await expect
    .poll(
      async () =>
        (
          (await (await api(a, '/notifications')).json()) as {
            notifications: { kind: string; handoff: { title: string } | null }[];
          }
        ).notifications.filter((n) => n.kind === 'handoff_done' && n.handoff?.title === TITLE)
          .length,
      { timeout: 30_000 },
    )
    .toBe(1);

  // (9) The team load shows B free.
  await a.goto('/team-load');
  const memberRow = a.getByRole('listitem', { name: 'Member Example' });
  await expect(async () => {
    await a.reload();
    await expect(memberRow).toContainText('Free', { timeout: 3_000 });
  }).toPass({ timeout: 30_000, intervals: [2_000] });

  // (10) A's report for this week: sent 1, done 1 more than before, B per person, no body text.
  await a.goto('/report');
  await a.getByRole('combobox', { name: 'Period' }).selectOption('this_week');
  const totals = a.getByRole('table', { name: 'Totals' });
  await expect(totals.getByRole('row', { name: /^Sent/ })).toContainText(String(before.sent + 1));
  await expect(totals.getByRole('row', { name: /^Done/ })).toContainText(String(before.done + 1));
  await expect(a.getByRole('table', { name: 'Per person' })).toContainText('Member Example');
  const reportText = (await a.locator('main').textContent()) ?? '';
  for (const word of [BODY_MARK, MESSAGE, ...FILE_WORDS]) expect(reportText).not.toContain(word);

  // (11) A service token sees nothing of any of it: no handoff route, no handoff event.
  const created = execFileSync(
    'pnpm',
    [
      '--silent',
      '--filter',
      '@torch/server',
      'service-token',
      'create-account',
      '--workspace',
      'demo',
      '--name',
      `Exit Integrator ${STAMP}`,
      '--teams',
      'ENG',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  const handle = /created service account (\S+)/.exec(created)?.[1];
  expect(handle).toBeTruthy();
  const token = execFileSync(
    'pnpm',
    [
      '--silent',
      '--filter',
      '@torch/server',
      'service-token',
      'create-token',
      '--workspace',
      'demo',
      '--account',
      handle as string,
      '--name',
      'exit',
    ],
    { cwd: root, encoding: 'utf8' },
  ).trim();
  const bearer = { authorization: `Bearer ${token}` };
  const inbox = await fetch(`${baseURL}/api/w/${workspaceId()}/handoffs/inbox`, {
    headers: bearer,
  });
  expect(inbox.status).toBe(401);
  await createIssueEvent(a, baseURL);
  const feed = await fetch(`${baseURL}/api/v1/events?limit=200`, { headers: bearer });
  expect(feed.status).toBe(200);
  const feedText = await feed.text();
  // Nothing of this handoff, and nothing but issue events (an unrelated issue may well have the word in its own text).
  for (const word of [TITLE, BODY_MARK, MESSAGE, PROJECT]) {
    expect(feedText.toLowerCase()).not.toContain(word.toLowerCase());
  }
  const events = (JSON.parse(feedText) as { events: { type: string; subject: { type: string } }[] })
    .events;
  expect(events.length).toBeGreaterThan(0);
  for (const event of events) {
    expect(event.type).toMatch(/^issue\./);
    expect(event.subject.type).toBe('issue');
  }
  expect((await fetch(`${baseURL}/api/v1/handoffs`, { headers: bearer })).status).toBe(404);
});
