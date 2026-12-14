import { expect, type Page, test } from '@playwright/test';
import { seedPerf } from '../../server/src/cli/seed-perf.ts';
import { createDb } from '../../server/src/db.ts';
import { focusHandedBack } from './helpers/dialogs.ts';
import { openRename } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

// The sync bar on 10,000 issues (docs/design.md section 14, ADR 0001 sections 2 and 5), measured in real Chromium
// against the dev server (React in development mode, so these numbers are a ceiling, not a best case):
//   local update < 100 ms, remote change < 1 s, cold start to interactive < 3 s, first remote edit after a cold load
//   < 1 s, and on the issue views: filter change, list/board switch and peek open < 100 ms (from the click to the frame
//   that shows the result; the median of three), and a keystroke in the filter field < 100 ms (the median) while a bulk
//   edit of 200 issues is still being sent. `pnpm e2e:perf` runs it; `pnpm e2e` does not.
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

const LOCAL_UPDATE_MS = 100;
const REMOTE_CHANGE_MS = 1000;
const COLD_START_MS = 3000;
const FIRST_REMOTE_EDIT_MS = 1000;
const VIEW_ACTION_MS = 100;
const PERF_COUNT = 10_000;
// Seeded priorities are the issue index modulo five, so one issue in five is urgent.
const URGENT_ISSUES = 2000;
const SHAPES_MODULE = '/src/sync/shapes.ts';
// The most one bulk action changes (`MAX_BULK`).
const BULK_ROWS = 200;
const KEYSTROKE_MS = 100;
// Search and the palette (design section 14): the request, end to end through the HTTP route, and what a person sees.
const SEARCH_P95_MS = 150;
const PALETTE_OPEN_MS = 100;
const LOCAL_RESULTS_MS = 100;
const SERVER_RESULTS_MS = 300;
// The Markdown editor (P1g2): a key in a 100,000-character description, and the `@` menu with its list already read.
const EDITOR_KEYSTROKE_MS = 100;
const EDITOR_MENU_MS = 100;
// The roadmap and the projects (P4i): the screen opening from a cold store, and what a person does on it.
const ROADMAP_OPEN_MS = 1000;
const ROADMAP_ACTION_MS = 100;
const PROJECTS_API_P95_MS = 150;
const PROJECT_OPEN_MS = 100;
const PERF_PROJECTS = 500;
// The field accepts 100,000 characters at most (`MAX_DESCRIPTION_LENGTH`) and takes no key past that, so the text is 100 short of it.
const LONG_DESCRIPTION_CHARS = 99_900;

type PerfIds = { workspaceId: string; teamId: string; issues: Record<number, string> };
let ids: PerfIds;

// Each run changes a few titles; this puts them back so a re-run starts from the seeded state.
const EDITED = [7, 13, 19];

const PERF_TEAM = `(select t.id from team t join workspace w on w.id = t.workspace_id
                     where w.slug = 'perf' and t.key = 'PERF')`;

/** How many issues of the performance team no longer have the priority the seed gave them (the index modulo five). */
async function perfPriorityDrift(restore = false): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    const where = `team_id = ${PERF_TEAM} and priority <> (number - 1) % 5`;
    if (restore) {
      await db.pool.query(`update issue set priority = (number - 1) % 5 where ${where}`);
      return 0;
    }
    const found = await db.pool.query<{ count: string }>(
      `select count(*) from issue where ${where}`,
    );
    return Number(found.rows[0]?.count);
  } finally {
    await db.close();
  }
}

/** A bulk edit moves 200 of them: they go back to the seed's priority. */
const restorePerfPriorities = async (): Promise<void> => {
  await perfPriorityDrift(true);
};

test.afterAll(restorePerfPriorities);

test.beforeAll(async () => {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (see .env.example)');
  const db = createDb(databaseUrl);
  try {
    await seedPerf(db.orm);
    await restorePerfPriorities();
    await db.pool.query(
      `update issue set title = 'PERF issue ' || number
        where team_id = (select t.id from team t join workspace w on w.id = t.workspace_id
                          where w.slug = 'perf' and t.key = 'PERF')
          and number = any($1) and title <> 'PERF issue ' || number`,
      [EDITED],
    );
    const found = await db.pool.query<{
      workspace_id: string;
      team_id: string;
      id: string;
      number: number;
    }>(
      `select i.workspace_id, i.team_id, i.id, i.number
         from issue i join team t on t.id = i.team_id join workspace w on w.id = t.workspace_id
        where w.slug = 'perf' and t.key = 'PERF' and i.number = any($1)`,
      [EDITED],
    );
    const first = found.rows[0];
    if (!first) throw new Error('the performance workspace has no issues');
    ids = {
      workspaceId: first.workspace_id,
      teamId: first.team_id,
      issues: Object.fromEntries(found.rows.map((row) => [row.number, row.id])),
    };
  } finally {
    await db.close();
  }
});

async function openPerfPage(browser: import('@playwright/test').Browser, baseURL?: string) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner', 'perf');
  return { context, page: await context.newPage() };
}

/** The page is interactive when the first issue is on screen. The list is windowed: the rows the specs edit (numbers 7, 13 and 19, all in the first group) are near the top. */
async function coldStart(page: Page): Promise<number> {
  await page.goto('/');
  await page.getByTestId('issue-title-1').waitFor({ state: 'visible' });
  // `performance.now()` counts from the start of the navigation.
  return page.evaluate(() => performance.now());
}

/** Changes a title in the database and returns how long the open page took to show it. */
async function remoteChange(page: Page, number: number, title: string): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL as string;
  const db = createDb(databaseUrl);
  try {
    const arrived = page.evaluate(
      ({ testid, title }) =>
        new Promise<number>((resolve) => {
          const timer = setInterval(() => {
            const title_ = document.querySelector(`[data-testid="${testid}"]`);
            if (title_?.textContent === title) {
              clearInterval(timer);
              resolve(Date.now());
            }
          }, 5);
        }),
      { testid: `issue-title-${number}`, title },
    );
    await db.pool.query('update issue set title = $1 where id = $2', [title, ids.issues[number]]);
    const committed = Date.now();
    return (await arrived) - committed;
  } finally {
    await db.close();
  }
}

const report = (name: string, ms: number) => console.info(`@perf ${name} ${Math.round(ms)} ms`);

test('@perf cold start to interactive < 3 s', async ({ browser, baseURL }) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  const ms = await coldStart(page);
  report('cold-start', ms);
  expect(ms).toBeLessThan(COLD_START_MS);
  await context.close();
});

test('@perf first remote edit after cold load < 1 s', async ({ browser, baseURL }) => {
  // A new browser context has no device copy: this is the first visit, with the whole list still being written to it.
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  const ms = await remoteChange(page, 13, `First edit ${crypto.randomUUID().slice(0, 8)}`);
  report('first-remote-edit', ms);
  expect(ms).toBeLessThan(FIRST_REMOTE_EDIT_MS);
  await context.close();
});

test('@perf remote change < 1 s and local update < 100 ms on a settled page', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  // Settled: the first sync and its writes to the device are done.
  await page.waitForTimeout(5000);

  const remote = await remoteChange(page, 7, `Remote ${crypto.randomUUID().slice(0, 8)}`);
  report('remote-change', remote);
  expect(remote).toBeLessThan(REMOTE_CHANGE_MS);

  const title = `Local ${crypto.randomUUID().slice(0, 8)}`;
  const field = await openRename(page, 19);
  // From the Enter key to the optimistic row being on screen: the collection holds the new title and a frame was drawn.
  const shown = page.evaluate(
    ({ module, workspaceId, teamId, issueId, title, testid }) =>
      new Promise<number>((resolve, reject) => {
        const input = document.querySelector<HTMLInputElement>(`[data-testid="${testid}"]`);
        if (!input) return reject(new Error('the rename field is not on the page'));
        input.addEventListener(
          'keydown',
          async (event) => {
            if (event.key !== 'Enter') return;
            const started = performance.now();
            const { syncRegistry } = await import(/* @vite-ignore */ module);
            const issues = syncRegistry.get({ kind: 'issues', workspaceId, teamId });
            const tick = () => {
              if (issues.get(issueId)?.title !== title) return setTimeout(tick, 0);
              requestAnimationFrame(() => resolve(performance.now() - started));
            };
            tick();
          },
          { capture: true, once: true },
        );
      }),
    {
      module: SHAPES_MODULE,
      workspaceId: ids.workspaceId,
      teamId: ids.teamId,
      issueId: ids.issues[19],
      title,
      testid: 'issue-title-input-19',
    },
  );
  await field.fill(title);
  await field.press('Enter');
  const local = await shown;
  report('local-update', local);
  expect(local).toBeLessThan(LOCAL_UPDATE_MS);
  await context.close();
});

/**
 * Starts a timer at the next click anywhere on the page and stops it at the first frame drawn after `ready` (source of a
 * function body expression, checked on every change of the page) holds. Call it before the click and await it after.
 */
function timeNextClick(page: Page, ready: string): Promise<number> {
  return page.evaluate(
    (source) =>
      new Promise<number>((resolve) => {
        const holds = new Function(`return (${source});`) as () => boolean;
        document.addEventListener(
          'click',
          () => {
            const started = performance.now();
            const done = () => requestAnimationFrame(() => resolve(performance.now() - started));
            if (holds()) return done();
            const observer = new MutationObserver(() => {
              if (!holds()) return;
              observer.disconnect();
              done();
            });
            observer.observe(document.body, {
              subtree: true,
              childList: true,
              attributes: true,
            });
          },
          { capture: true, once: true },
        );
      }),
    ready,
  );
}

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;

const LIST_FULL = `document.querySelector('.issue-list')?.getAttribute('data-issue-count') === '${PERF_COUNT}'`;

test('@perf filter change, list/board switch and peek open < 100 ms on 10,000 issues', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  await page.waitForTimeout(5000);
  await page.waitForFunction(`${LIST_FULL}`);

  // Filter change: Priority = Urgent narrows 10,000 issues to a fifth; Clear brings them back.
  const filter: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await page.locator('.popover').getByRole('button', { name: 'Priority', exact: true }).click();
    const option = page.getByRole('option', { name: /^Urgent/ });
    await option.waitFor();
    const took = timeNextClick(
      page,
      `document.querySelector('.issue-list')?.getAttribute('data-issue-count') === '${URGENT_ISSUES}'`,
    );
    await option.click();
    filter.push(await took);
    await page.keyboard.press('Escape');
    const cleared = timeNextClick(page, LIST_FULL);
    await page.getByRole('button', { name: 'Clear' }).click();
    await cleared;
  }
  report('filter-change', median(filter));
  expect(median(filter)).toBeLessThan(VIEW_ACTION_MS);

  // List <-> board.
  const switches: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    for (const [layout, ready] of [
      [
        'Board',
        `document.querySelector('.board')?.getAttribute('data-issue-count') === '${PERF_COUNT}'`,
      ],
      ['List', LIST_FULL],
    ] as const) {
      await page.getByRole('button', { name: 'Display' }).click();
      const radio = page.getByRole('radio', { name: layout });
      await radio.waitFor();
      const took = timeNextClick(page, ready);
      await radio.click();
      switches.push(await took);
      await page.keyboard.press('Escape');
    }
  }
  report('list-board-switch', median(switches));
  expect(median(switches)).toBeLessThan(VIEW_ACTION_MS);

  // Peek: a click on a row opens the side panel.
  const peeks: number[] = [];
  for (const number of [7, 13, 19]) {
    const took = timeNextClick(page, `!!document.querySelector('[data-testid="issue-peek"]')`);
    await page.getByTestId(`issue-${number}`).click({ position: { x: 4, y: 4 } });
    peeks.push(await took);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('issue-peek')).toHaveCount(0);
  }
  report('peek-open', median(peeks));
  expect(median(peeks)).toBeLessThan(VIEW_ACTION_MS);
  await context.close();
});

/**
 * Starts timing every keystroke in the field: from the key going down to the first frame drawn after the field took it.
 * `window.__keystrokes` collects the milliseconds, one per key.
 */
function timeKeystrokes(page: Page, selector: string): Promise<void> {
  return page.evaluate((selector) => {
    const field = document.querySelector<HTMLInputElement>(selector);
    if (!field) throw new Error('the field is not on the page');
    const taken: number[] = [];
    (window as unknown as { __keystrokes: number[] }).__keystrokes = taken;
    let started = 0;
    field.addEventListener(
      'keydown',
      () => {
        started = performance.now();
      },
      { capture: true },
    );
    field.addEventListener('input', () => {
      const from = started;
      requestAnimationFrame(() => taken.push(performance.now() - from));
    });
  }, selector);
}

const keystrokesTimed = (page: Page): Promise<number[]> =>
  page.evaluate(() => (window as unknown as { __keystrokes: number[] }).__keystrokes.slice());

test('@perf a keystroke in the filter field < 100 ms while a 200-issue bulk edit is still being sent', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  await page.waitForTimeout(5000);
  await page.waitForFunction(`${LIST_FULL}`);

  // Select 200 rows from the keyboard, then give them all one priority from the bar.
  for (let row = 0; row < BULK_ROWS; row += 1) {
    await page.keyboard.press('j');
    await page.keyboard.press('x');
  }
  const bar = page.getByRole('toolbar', { name: 'Change the selected issues' });
  await expect(bar).toContainText(`${BULK_ROWS} selected`);

  let sent = 0;
  page.on('response', (response) => {
    if (response.request().method() === 'PATCH' && response.url().includes('/issues/')) sent += 1;
  });
  await bar.getByRole('button', { name: 'Priority', exact: true }).click();
  await page.getByRole('option', { name: 'Urgent' }).click();

  // The writes are on their way (the queue is not empty yet) while the person types in the filter.
  await page.keyboard.press('/');
  await timeKeystrokes(page, '.filter-bar__text');
  const text = 'PERF 4';
  for (const character of text) await page.keyboard.press(character === ' ' ? 'Space' : character);
  await expect.poll(() => keystrokesTimed(page).then((taken) => taken.length)).toBe(text.length);
  const keystrokes = await keystrokesTimed(page);
  const sentWhileTyping = sent;
  report('filter-keystroke', median(keystrokes));
  report('filter-keystroke-max', Math.max(...keystrokes));
  expect(sentWhileTyping, 'the queue was already empty: nothing was being sent').toBeLessThan(
    BULK_ROWS,
  );
  expect(median(keystrokes)).toBeLessThan(KEYSTROKE_MS);

  // Every write still gets there.
  // Every write that changes something gets there (an issue that already had the priority is not written), and each
  // one is a changed row.
  let last = -1;
  await expect
    .poll(
      async () => {
        const stable = sent === last;
        last = sent;
        return stable && sent > 0;
      },
      { intervals: [2000], timeout: 60_000 },
    )
    .toBe(true);
  expect(sent).toBeGreaterThanOrEqual(BULK_ROWS * 0.7);
  expect(await perfPriorityDrift()).toBe(sent);
  await context.close();
});

// ---- search and the palette ----

/** Five of each kind of query, so the 30 requests are title words, description words, prefixes, typos, identifiers and broad prefixes. */
const SEARCH_QUERIES = [
  ...[101, 2024, 4242, 7777, 9876].map((number) => `issue ${number}`),
  ...['retry', 'webhook', 'invoice', 'latency', 'rollback'],
  ...['migra', 'notif', 'perm', 'schem', 'repo'],
  ...[101, 2024, 4242, 7777, 9876].map((number) => `isue ${number}`),
  ...[101, 2024, 4242, 7777, 9876].map((number) => `PERF-${number}`),
  // Two letters: the prefix of every title, of every description word that starts with it.
  ...['pe', 'is', 're', 'mi', 'no'],
];
/** One of each kind, not in the 30: the first request of a kind warms what the database keeps in memory. */
const WARM_QUERIES = ['issue 5', 'cache', 'sess', 'isue 5', 'PERF-5', 'to'];

const percentile = (values: number[], fraction: number) =>
  [...values].sort((a, b) => a - b)[
    Math.min(values.length - 1, Math.ceil(values.length * fraction) - 1)
  ] as number;

test('@perf search p95 < 150 ms over 30 requests, a broad two-letter prefix among them', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  await page.waitForTimeout(3000);

  const answers = await page.evaluate(
    async ({ workspaceId, queries, warm }) => {
      const ask = async (q: string) => {
        const started = performance.now();
        const response = await fetch(`/api/w/${workspaceId}/search?q=${encodeURIComponent(q)}`);
        const body = (await response.json()) as { hits?: unknown[] };
        return {
          q,
          status: response.status,
          hits: body.hits?.length ?? -1,
          ms: performance.now() - started,
        };
      };
      for (const q of warm) await ask(q);
      const measured = [];
      for (const q of queries) measured.push(await ask(q));
      return measured;
    },
    { workspaceId: ids.workspaceId, queries: SEARCH_QUERIES, warm: WARM_QUERIES },
  );

  expect(answers).toHaveLength(30);
  for (const answer of answers) expect(answer.status, answer.q).toBe(200);
  // The queries find something: a search that answers fast because it found nothing proves nothing.
  for (const answer of answers) expect(answer.hits, answer.q).toBeGreaterThan(0);
  const times = answers.map((answer) => answer.ms);
  report('search-p95', percentile(times, 0.95));
  report('search-median', median(times));
  report('search-max', Math.max(...times));
  expect(percentile(times, 0.95)).toBeLessThan(SEARCH_P95_MS);
  await context.close();
});

/**
 * Starts a timer at the next key pressed anywhere on the page and stops it at the first frame drawn after `ready` (a
 * function body expression, checked on every change of the page) holds.
 */
function timeNextKey(page: Page, ready: string): Promise<number> {
  return page.evaluate(
    (source) =>
      new Promise<number>((resolve) => {
        const holds = new Function(`return (${source});`) as () => boolean;
        document.addEventListener(
          'keydown',
          () => {
            const started = performance.now();
            const done = () => requestAnimationFrame(() => resolve(performance.now() - started));
            const observer = new MutationObserver(() => {
              if (!holds()) return;
              observer.disconnect();
              done();
            });
            observer.observe(document.body, { subtree: true, childList: true, attributes: true });
          },
          { capture: true, once: true },
        );
      }),
    ready,
  );
}

/** From the next key to the first frame drawn once something matching `selector` has the focus. */
function timeNextKeyToFocus(page: Page, selector: string): Promise<number> {
  return page.evaluate(
    (target) =>
      new Promise<number>((resolve) => {
        document.addEventListener(
          'keydown',
          () => {
            const started = performance.now();
            const done = () => requestAnimationFrame(() => resolve(performance.now() - started));
            if (document.activeElement?.matches(target)) return done();
            const onFocus = (event: FocusEvent) => {
              if (!(event.target instanceof Element) || !event.target.matches(target)) return;
              document.removeEventListener('focusin', onFocus, true);
              done();
            };
            document.addEventListener('focusin', onFocus, true);
          },
          { capture: true, once: true },
        );
      }),
    selector,
  );
}

test('@perf Cmd+K to the focused input < 100 ms, first character to local results < 100 ms, last keystroke to the first server hit < 300 ms', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  // Settled, and the palette's chunk read while the browser was idle.
  await page.waitForTimeout(5000);
  const field = page.getByRole('combobox');

  const opens: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    const took = timeNextKeyToFocus(page, '[role="combobox"]');
    await page.keyboard.press('ControlOrMeta+k');
    opens.push(await took);
    await expect(field).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    await focusHandedBack(page);
  }
  report('palette-open', median(opens));
  expect(median(opens)).toBeLessThan(PALETTE_OPEN_MS);

  await page.keyboard.press('ControlOrMeta+k');
  await expect(field).toBeFocused();
  const everything = await page.locator('[cmdk-item]').count();
  expect(everything).toBeGreaterThan(3);
  const locals: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    const took = timeNextKey(
      page,
      `document.querySelectorAll('[cmdk-item]').length < ${everything}`,
    );
    await page.keyboard.press('p');
    locals.push(await took);
    await page.keyboard.press('Backspace');
    await expect(page.locator('[cmdk-item]')).toHaveCount(everything);
  }
  report('palette-local-results', median(locals));
  expect(median(locals)).toBeLessThan(LOCAL_RESULTS_MS);

  // The identifier of the issue is the first hit only once the last character is in: the earlier ones find a shorter number.
  const servers: number[] = [];
  for (const target of ['PERF-123', 'PERF-456', 'PERF-789', 'PERF-1357', 'PERF-2468']) {
    await field.fill(target.slice(0, -1));
    // The answer for the shorter text has arrived (and the debounce is over) before the last key is timed.
    await expect(page.locator('.palette-hit__id').first()).toHaveText(target.slice(0, -1));
    const took = timeNextKey(
      page,
      `document.querySelector('.palette-hit__id')?.textContent === '${target}'`,
    );
    await page.keyboard.press(target.slice(-1));
    servers.push(await took);
    await field.fill('');
  }
  report('palette-server-results', median(servers));
  expect(median(servers)).toBeLessThan(SERVER_RESULTS_MS);
  await context.close();
});

/** The new issue dialog of the performance team, open, with the description field focused. */
async function openCreateDialog(page: Page) {
  await page.getByTestId('create-issue').click();
  const description = page.getByRole('dialog').getByRole('textbox', { name: 'Description' });
  await expect(description).toBeVisible();
  return description;
}

test('@perf a keystroke in the editor < 100 ms on a 99,900-character description (the field holds 100,000 at most)', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  await page.waitForTimeout(3000);
  const description = await openCreateDialog(page);
  const words = 'The quick brown fox jumps over the lazy dog and `keeps` going. ';
  await description.fill(
    words.repeat(Math.ceil(LONG_DESCRIPTION_CHARS / words.length)).slice(0, LONG_DESCRIPTION_CHARS),
  );
  expect(
    await description.evaluate((element) => (element as HTMLTextAreaElement).value.length),
  ).toBe(LONG_DESCRIPTION_CHARS);

  const selector = 'textarea[aria-label="Description"]';
  await description.focus();
  await timeKeystrokes(page, selector);
  // At the end of the text, then in the middle of it (a key there makes the browser lay out the text on both sides).
  for (let key = 0; key < 6; key += 1) {
    await page.keyboard.type('a');
    await page.waitForTimeout(60);
  }
  await description.evaluate((element) => {
    const field = element as HTMLTextAreaElement;
    field.setSelectionRange(field.value.length / 2, field.value.length / 2);
  });
  for (let key = 0; key < 6; key += 1) {
    await page.keyboard.type('b');
    await page.waitForTimeout(60);
  }
  const taken = await keystrokesTimed(page);
  expect(taken.length).toBe(12);
  report('editor-keystroke-100k', median(taken));
  expect(median(taken)).toBeLessThan(EDITOR_KEYSTROKE_MS);
  await context.close();
});

test('@perf the @ menu opens < 100 ms once the list of people is read', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  await page.waitForTimeout(3000);
  const description = await openCreateDialog(page);
  await description.click();
  const entry = '[data-testid="editor-menu"] [role="option"]';

  // The first open may wait for the list; it is read once the editor is on the page, so this one shows it is there.
  await page.keyboard.type('@');
  await expect(page.locator(entry).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('editor-menu')).toHaveCount(0);

  const opens: number[] = [];
  for (let run = 0; run < 5; run += 1) {
    const took = timeNextKey(page, `document.querySelector('${entry}') !== null`);
    await page.keyboard.type('@');
    opens.push(await took);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Backspace');
    await expect(page.getByTestId('editor-menu')).toHaveCount(0);
  }
  report('editor-at-menu', median(opens));
  expect(median(opens)).toBeLessThan(EDITOR_MENU_MS);
  await context.close();
});

/**
 * Starts a timer at the next event of `type` anywhere on the page and stops it at the first frame drawn after `ready` (a
 * function body expression, checked on every change of the page) holds.
 */
function timeNextEvent(page: Page, type: string, ready: string): Promise<number> {
  return page.evaluate(
    ({ type, source }) =>
      new Promise<number>((resolve) => {
        const holds = new Function(`return (${source});`) as () => boolean;
        document.addEventListener(
          type,
          () => {
            const started = performance.now();
            const done = () => requestAnimationFrame(() => resolve(performance.now() - started));
            if (holds()) return done();
            const observer = new MutationObserver(() => {
              if (!holds()) return;
              observer.disconnect();
              done();
            });
            observer.observe(document.body, { subtree: true, childList: true, attributes: true });
          },
          { capture: true, once: true },
        );
      }),
    { type, source: ready },
  );
}

/**
 * `timeNextEvent`, with the listener known to be on the page before this returns: the key of a fast typist can reach the
 * page before a listener that was only sent. Await the result of the returned function after the key.
 */
async function armNextKey(page: Page, ready: string): Promise<() => Promise<number>> {
  await page.evaluate((source) => {
    const holds = new Function(`return (${source});`) as () => boolean;
    (window as unknown as { __timed: Promise<number> }).__timed = new Promise<number>((resolve) => {
      document.addEventListener(
        'keydown',
        () => {
          const started = performance.now();
          const done = () => requestAnimationFrame(() => resolve(performance.now() - started));
          const observer = new MutationObserver(() => {
            if (!holds()) return;
            observer.disconnect();
            done();
          });
          observer.observe(document.body, { subtree: true, childList: true, attributes: true });
        },
        { capture: true, once: true },
      );
    });
  }, ready);
  return () => page.evaluate(() => (window as unknown as { __timed: Promise<number> }).__timed);
}

const GRID = `document.querySelector('.roadmap__scroller')`;
const FIRST_BAR = `document.querySelector('[data-testid^="roadmap-bar-"]') !== null`;

test('@perf roadmap on 500 projects opens < 1 s and zoom, group, scroll and filter respond < 100 ms', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await openPerfPage(browser, baseURL);

  // Opening: from the click on the sidebar entry to the first bar painted, with the projects not read yet (a reload
  // empties the in-memory list). The median of three.
  const opens: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    await coldStart(page);
    await page.waitForTimeout(1500);
    const took = timeNextClick(page, FIRST_BAR);
    await page.getByRole('link', { name: 'Roadmap' }).click();
    opens.push(await took);
    await expect(page.getByRole('grid', { name: 'Roadmap timeline' })).toBeVisible();
  }
  report('roadmap-open', median(opens));
  expect(median(opens)).toBeLessThan(ROADMAP_OPEN_MS);

  // On the open screen, with every project read.
  await page.waitForFunction(`${GRID}?.getAttribute('data-row-count') === '${PERF_PROJECTS}'`);
  await page.waitForTimeout(1500);

  const zooms: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    for (const [name, scale] of [
      ['Weeks', 'week'],
      ['Quarters', 'quarter'],
      ['Months', 'month'],
    ] as const) {
      const took = timeNextClick(page, `${GRID}?.getAttribute('data-scale') === '${scale}'`);
      await page.getByRole('button', { name, exact: true }).click();
      zooms.push(await took);
    }
  }
  report('roadmap-zoom', median(zooms));
  expect(median(zooms)).toBeLessThan(ROADMAP_ACTION_MS);

  // Grouping by team puts the 100 two-team projects under both teams: 500 + 100 rows and two headers.
  const groups: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    const grouped = timeNextEvent(page, 'change', `${GRID}?.getAttribute('data-group') === 'team'`);
    await page.getByLabel('Group by').selectOption('team');
    groups.push(await grouped);
    const flat = timeNextEvent(page, 'change', `${GRID}?.getAttribute('data-group') === 'none'`);
    await page.getByLabel('Group by').selectOption('none');
    groups.push(await flat);
  }
  report('roadmap-group', median(groups));
  expect(median(groups)).toBeLessThan(ROADMAP_ACTION_MS);

  // One scroll step of 40 rows, down and back up: from the scroll to the frame that holds the new window.
  const scrolls: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    for (const [top, first] of [
      [40 * 36, 30],
      [0, 0],
    ] as const) {
      scrolls.push(
        await page.evaluate(
          ({ top, first }) =>
            new Promise<number>((resolve) => {
              const grid = document.querySelector<HTMLElement>('.roadmap__scroller');
              if (!grid) throw new Error('no roadmap');
              const started = performance.now();
              const check = () => {
                if (Number(grid.getAttribute('data-window-first')) !== first) return false;
                requestAnimationFrame(() => resolve(performance.now() - started));
                return true;
              };
              const observer = new MutationObserver(() => check() && observer.disconnect());
              observer.observe(grid, { attributes: true, attributeFilter: ['data-window-first'] });
              grid.scrollTop = top;
            }),
          { top, first },
        ),
      );
    }
  }
  report('roadmap-scroll', median(scrolls));
  expect(median(scrolls)).toBeLessThan(ROADMAP_ACTION_MS);

  // A key in the name filter: how many rows are left is known from the names the seed gave.
  const names = Array.from(
    { length: PERF_PROJECTS },
    (_, i) => `perf project ${String(i + 1).padStart(3, '0')}`,
  );
  const keys: number[] = [];
  const filter = page.getByRole('searchbox', { name: 'Filter by name' });
  for (let run = 0; run < 3; run += 1) {
    await filter.click();
    let typed = '';
    for (const key of ['4', '0', '1']) {
      typed += key;
      const left = names.filter((name) => name.includes(typed)).length;
      const took = await armNextKey(page, `${GRID}?.getAttribute('data-row-count') === '${left}'`);
      await page.keyboard.type(key);
      keys.push(await took());
    }
    await filter.fill('');
    await page.waitForFunction(`${GRID}?.getAttribute('data-row-count') === '${PERF_PROJECTS}'`);
  }
  report('roadmap-filter-key', median(keys));
  expect(median(keys)).toBeLessThan(ROADMAP_ACTION_MS);
  await context.close();
});

test('@perf projects list p95 < 150 ms over 30 requests', async ({ browser, baseURL }) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await coldStart(page);
  await page.waitForTimeout(3000);
  const answers = await page.evaluate(async (workspaceId) => {
    const ask = async () => {
      const started = performance.now();
      const response = await fetch(`/api/w/${workspaceId}/projects?limit=200`);
      const body = (await response.json()) as { projects?: unknown[] };
      return {
        status: response.status,
        n: body.projects?.length ?? -1,
        ms: performance.now() - started,
      };
    };
    // The first request warms what the database keeps in memory.
    await ask();
    const measured = [];
    for (let i = 0; i < 30; i += 1) measured.push(await ask());
    return measured;
  }, ids.workspaceId);
  expect(answers).toHaveLength(30);
  for (const answer of answers) {
    expect(answer.status).toBe(200);
    // A full page: an answer that is fast because it holds nothing proves nothing.
    expect(answer.n).toBe(200);
  }
  const times = answers.map((answer) => answer.ms);
  report('projects-list-p95', percentile(times, 0.95));
  report('projects-list-median', median(times));
  expect(percentile(times, 0.95)).toBeLessThan(PROJECTS_API_P95_MS);
  await context.close();
});

test('@perf project detail opens < 100 ms from the store', async ({ browser, baseURL }) => {
  const { context, page } = await openPerfPage(browser, baseURL);
  await page.goto('/projects');
  await page
    .getByTestId(/^project-name-/)
    .first()
    .waitFor({ state: 'visible' });
  await page.waitForTimeout(1500);
  const opens: number[] = [];
  for (const nth of [0, 1, 2, 3, 4]) {
    const link = page.getByTestId(/^project-name-/).nth(nth);
    const took = timeNextClick(
      page,
      `document.querySelector('[data-testid="project-header"]') !== null`,
    );
    await link.click();
    opens.push(await took);
    await page.goBack();
    await page
      .getByTestId(/^project-name-/)
      .first()
      .waitFor({ state: 'visible' });
  }
  report('project-open', median(opens));
  expect(median(opens)).toBeLessThan(PROJECT_OPEN_MS);
  await context.close();
});
