// Comments, files and documents, end to end: two people in two browser contexts, the real server, the real shapes and the
// real storage service. The components are mounted by the harness page (e2e/harness), since the routes that mount them
// belong to the issue screens.
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { openSessionAs } from './helpers/session.ts';
import type { DemoRole } from './helpers/sign-in.ts';

// A 1x1 PNG: real magic bytes, so the server's check of the stored object passes.
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

type Ids = {
  workspace: string;
  engTeam: string;
  opsTeam: string;
  engIssue: string;
  opsIssue: string;
};

async function demoIds(): Promise<Ids> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const found = await db.pool.query<{
      key: string;
      team: string;
      issue: string;
      workspace: string;
    }>(
      `select distinct on (t.key) t.key, t.id as team, i.id as issue, w.id as workspace
         from issue i join team t on t.id = i.team_id join workspace w on w.id = i.workspace_id
        where w.slug = 'demo' and t.key in ('ENG', 'OPS')
        order by t.key, i.number`,
    );
    const eng = found.rows.find((row) => row.key === 'ENG');
    const ops = found.rows.find((row) => row.key === 'OPS');
    if (!eng || !ops) throw new Error('the demo workspace has no ENG and OPS issues');
    return {
      workspace: eng.workspace,
      engTeam: eng.team,
      opsTeam: ops.team,
      engIssue: eng.issue,
      opsIssue: ops.issue,
    };
  } finally {
    await db.close();
  }
}

async function countComments(body: string): Promise<number> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const result = await db.pool.query<{ n: string }>(
      'select count(*) as n from comment where body = $1',
      [body],
    );
    return Number(result.rows[0]?.n ?? 0);
  } finally {
    await db.close();
  }
}

async function person(browser: Browser, baseURL: string | undefined, role: DemoRole) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  return { context, page: await context.newPage() };
}

const harness = (params: Record<string, string>) =>
  `/e2e/harness/index.html?${new URLSearchParams(params)}`;
const issueView = (ids: Ids) => harness({ view: 'issue', team: ids.engTeam, issue: ids.engIssue });
const unique = () => crypto.randomUUID().slice(0, 8);

// What the other person's page waits for after a change. It is not instant by design: the server bumps the issue, the
// live issues shape says so, and the snapshot is read again after a gap of up to 3 s (MIN_GAP_MS), on top of the moment
// Electric needs to pick the write up from the WAL, which is seconds on a loaded CI runner.
const PROPAGATION = { timeout: 20_000 };

/** The thread of the page that holds `marker`: the text of a comment the test wrote, unique to this run. */
const threadWith = (page: Page, marker: string) =>
  page.locator('[data-testid^="thread-"]').filter({ hasText: marker });

/** The comments of the issue are on screen (not the loading skeleton) and the person can write. */
async function commentsReady(page: Page) {
  await expect(page.getByTestId('comment-thread')).toBeVisible();
  await expect(page.getByText(/Loading comments/)).toBeHidden();
  await expect(page.getByRole('textbox', { name: 'Write a comment' })).toBeEnabled();
}

async function send(page: Page, label: string, text: string) {
  await page.getByRole('textbox', { name: label }).fill(text);
  await page.keyboard.press('Control+Enter');
}

test.describe
  .serial('comments and files', () => {
    let ids: Ids;
    let alice: { context: BrowserContext; page: Page };
    let bruno: { context: BrowserContext; page: Page };

    test.beforeAll(async ({ browser, baseURL }) => {
      ids = await demoIds();
      alice = await person(browser, baseURL, 'member');
      bruno = await person(browser, baseURL, 'admin');
      await alice.page.goto(issueView(ids));
      await bruno.page.goto(issueView(ids));
      await commentsReady(alice.page);
      await commentsReady(bruno.page);
    });
    test.afterAll(async () => {
      await alice?.context.close();
      await bruno?.context.close();
    });

    test('a comment reaches the other person, who replies and reacts; the first resolves; an edit keeps its history', async () => {
      // Every run writes its own text and looks only at its own thread: the issue may already hold the comments (and
      // resolved threads) of an earlier attempt of this test, since a retry runs on the same database.
      const text = `First comment ${unique()}`;
      await send(alice.page, 'Write a comment', text);
      await expect(alice.page.getByText(text)).toBeVisible();
      // The server bumps the issue, the live issues shape says so, and the other page reads the comments again.
      await expect(bruno.page.getByText(text)).toBeVisible(PROPAGATION);

      // The author edits: the new text shows, the first one stays in the history.
      const edited = `${text} (edited)`;
      const aliceThread = threadWith(alice.page, text);
      await aliceThread.getByRole('button', { name: 'More actions' }).click();
      await alice.page.getByRole('menuitem', { name: 'Edit' }).click();
      await alice.page.getByRole('textbox', { name: 'Edit' }).fill(edited);
      await alice.page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(alice.page.getByText(edited)).toBeVisible();
      await expect(bruno.page.getByText(edited)).toBeVisible(PROPAGATION);
      await aliceThread.getByRole('button', { name: /edited/ }).click();
      const history = alice.page.getByTestId('edit-history');
      await expect(history.getByText(text, { exact: true })).toBeVisible();
      await expect(history.getByText('Current version')).toBeVisible();
      await alice.page.keyboard.press('Escape');

      // The other person replies and reacts.
      const reply = `Reply ${unique()}`;
      const thread = threadWith(bruno.page, text);
      await thread.getByRole('button', { name: 'Reply' }).click();
      await send(bruno.page, 'Reply to Member Example', reply);
      await expect(bruno.page.getByText(reply)).toBeVisible();
      await thread.getByRole('button', { name: 'Add reaction' }).first().click();
      await bruno.page.getByRole('button', { name: 'React with 🎉' }).click();
      await expect(alice.page.getByText(reply)).toBeVisible(PROPAGATION);
      await expect(aliceThread.getByRole('button', { name: /React with 🎉 \(1\)/ })).toBeVisible(
        PROPAGATION,
      );

      // The first person resolves the thread; both see it collapsed with who resolved it. A collapsed thread no longer
      // shows the text, so it is found by its id from here on.
      const threadId = await aliceThread.getAttribute('data-testid');
      if (!threadId) throw new Error('the thread has no test id');
      await aliceThread.getByRole('button', { name: 'Resolve thread' }).click();
      await expect(
        alice.page.getByTestId(threadId).getByText('Resolved by Member Example'),
      ).toBeVisible();
      await expect(
        bruno.page.getByTestId(threadId).getByText('Resolved by Member Example'),
      ).toBeVisible(PROPAGATION);
    });

    test('a PNG goes to the storage and the other person sees it and downloads it; an html file is refused', async () => {
      // A name of its own: a retry of this test finds the file of the attempt before it on the same issue.
      const fileName = `pixel-${unique()}.png`;
      await alice.page.getByTestId('file-input').setInputFiles({
        name: fileName,
        mimeType: 'image/png',
        buffer: PIXEL,
      });
      const row = (page: Page) =>
        page.locator('li[data-testid^="attachment-"]').filter({ hasText: fileName });
      await expect(row(alice.page)).toBeVisible({ timeout: 15_000 });
      await expect(row(bruno.page)).toBeVisible(PROPAGATION);

      // The thumbnail and the download are the server's own address; it redirects to a short-lived signed one.
      const id = ((await row(bruno.page).getAttribute('data-testid')) ?? '').replace(
        'attachment-',
        '',
      );
      const download = await bruno.page.request.get(
        `/api/w/${ids.workspace}/attachments/${id}/file`,
      );
      expect(download.ok()).toBe(true);
      expect(download.headers()['content-type']).toContain('image/png');
      expect((await download.body()).equals(PIXEL)).toBe(true);
      const thumb = row(bruno.page).getByRole('img', { name: fileName });
      await expect
        .poll(() => thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
        .toBe(1);

      // An html file never reaches the server or the storage.
      const requests: string[] = [];
      alice.page.on('request', (request) => requests.push(request.url()));
      await alice.page.getByTestId('file-input').setInputFiles({
        name: 'page.html',
        mimeType: 'text/html',
        buffer: Buffer.from('<script>alert(1)</script>'),
      });
      await expect(alice.page.getByText('This type of file is not allowed.')).toBeVisible();
      expect(requests.filter((url) => url.includes('/attachments'))).toEqual([]);
    });

    test('a person outside the team never sees the comments of its issue', async ({
      browser,
      baseURL,
    }) => {
      const owner = await person(browser, baseURL, 'owner');
      const secret = `Private note ${unique()}`;
      const written = await owner.context.request.post(
        `/api/w/${ids.workspace}/issues/${ids.opsIssue}/comments`,
        {
          data: { body: secret },
          headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' },
        },
      );
      expect(written.status()).toBe(201);

      const guest = await person(browser, baseURL, 'guest');
      try {
        const shape = await guest.context.request.get(
          `/api/sync/w/${ids.workspace}/issues/${ids.opsIssue}/comments?offset=-1`,
        );
        expect(shape.status()).toBe(404);
        const rest = await guest.context.request.get(
          `/api/w/${ids.workspace}/issues/${ids.opsIssue}/comments`,
        );
        expect(rest.status()).toBe(404);

        // A page that asks for that issue anyway shows nothing of it.
        await guest.page.goto(harness({ view: 'issue', team: ids.engTeam, issue: ids.opsIssue }));
        await expect(guest.page.getByTestId('comment-thread')).toBeVisible();
        await guest.page.waitForTimeout(1500);
        await expect(guest.page.getByText(secret)).toHaveCount(0);
        await expect(guest.page.locator('[data-testid^="thread-"]')).toHaveCount(0);
      } finally {
        await guest.context.close();
        await owner.context.close();
      }
    });

    test('a team document is created and edited by one person and read by the other', async () => {
      await alice.page.goto(harness({ view: 'documents', team: ids.engTeam }));
      await bruno.page.goto(harness({ view: 'documents', team: ids.engTeam }));
      await alice.page.getByRole('button', { name: 'New document' }).click();

      const title = `Runbook ${unique()}`;
      const body = `# Steps\n\nBody ${unique()}`;
      await alice.page.getByRole('textbox', { name: 'Title' }).fill(title);
      await alice.page.getByRole('textbox', { name: 'Document text' }).fill(body);
      await alice.page.keyboard.press('Control+s');
      await expect(alice.page.getByText('Saved')).toBeVisible();

      // The titles are a live shape: the other person's list shows it without a reload; opening it reads the body.
      await expect(bruno.page.getByText(title)).toBeVisible(PROPAGATION);
      await bruno.page.getByText(title).click();
      await expect(bruno.page.getByRole('textbox', { name: 'Document text' })).toHaveValue(
        body,
        PROPAGATION,
      );

      // The history keeps the first text once the second is saved.
      const second = `${body}\n\nSecond paragraph`;
      await alice.page.getByRole('textbox', { name: 'Document text' }).fill(second);
      await alice.page.keyboard.press('Control+s');
      await expect(bruno.page.getByRole('textbox', { name: 'Document text' })).toHaveValue(
        second,
        PROPAGATION,
      );
      await bruno.page.getByRole('button', { name: 'History' }).click();
      await expect(bruno.page.getByTestId('revision-list').getByText(/Body/).first()).toBeVisible();
    });

    test('a comment written offline appears after reconnecting, once', async () => {
      await alice.page.goto(issueView(ids));
      // Only go offline once the comments are on screen and the person can write: the thread shows its skeleton while
      // the shape loads, and a comment written before that has no list to show up in.
      await commentsReady(alice.page);
      const text = `Offline comment ${unique()}`;
      await alice.context.setOffline(true);
      await send(alice.page, 'Write a comment', text);
      // It shows at once, marked as being sent, and waits in the queue.
      const sending = alice.page.getByTestId(/^comment-pending/).filter({ hasText: text });
      await expect(sending.getByText('Sending…')).toBeVisible();

      await alice.context.setOffline(false);
      await expect(alice.page.getByText('Sending…')).toHaveCount(0, { timeout: 20_000 });
      await expect(alice.page.getByText(text)).toHaveCount(1);
      await expect.poll(() => countComments(text), { timeout: 10_000 }).toBe(1);
    });
  });
