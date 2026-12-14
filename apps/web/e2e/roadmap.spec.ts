// The roadmap, end to end: the demo projects on the timeline, grouped by team, a click on a bar opens the project and Back
// keeps the zoom and the grouping; a guest sees only the projects of their own teams; a milestone is a marker on its
// project's row; the keyboard moves between rows and opens one; and the screen has no accessibility violation in either
// theme (colour contrast included, which needs a real browser).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { clearProjects, createProjectAs, teamIdOf } from './helpers/projects.ts';
import { openSessionAs } from './helpers/session.ts';
import type { DemoRole } from './helpers/sign-in.ts';

test.describe.configure({ mode: 'serial' });

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;

test.beforeEach(clearProjects);
test.afterAll(clearProjects);

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function person(browser: Browser, baseURL: string | undefined, role: DemoRole, path: string) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, role);
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

/** Three projects: one of ENG with a milestone, one of OPS, one of both teams. */
async function makeProjects(browser: Browser, baseURL: string | undefined) {
  const owner = await person(browser, baseURL, 'owner', '/');
  const eng = await teamIdOf('ENG');
  const ops = await teamIdOf('OPS');
  const headers = { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' };
  const make = async (input: Record<string, unknown>) => {
    const id = await createProjectAs(
      owner.context,
      baseURL,
      input as { name: string; teamIds: string[] },
    );
    return id;
  };
  const apollo = await make({
    name: 'Apollo',
    teamIds: [eng],
    status: 'started',
    startDate: day(-20),
    targetDate: day(40),
  });
  const borealis = await make({
    name: 'Borealis',
    teamIds: [ops],
    status: 'planned',
    startDate: day(10),
    targetDate: day(90),
  });
  const shared = await make({
    name: 'Shared work',
    teamIds: [eng, ops],
    status: 'started',
    startDate: day(-5),
    targetDate: day(25),
  });
  const milestone = await owner.context.request.post(
    `/api/w/${workspaceId()}/projects/${apollo}/milestones`,
    {
      data: { name: 'Beta', targetDate: day(10) },
      headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
    },
  );
  expect(milestone.status()).toBe(201);
  await owner.context.close();
  return { apollo, borealis, shared };
}

const grid = (page: Page) => page.getByRole('grid', { name: 'Roadmap timeline' });

test('group by team, click a bar, Back keeps the zoom and the grouping', async ({
  browser,
  baseURL,
}) => {
  const { apollo } = await makeProjects(browser, baseURL);
  const { page, context } = await person(browser, baseURL, 'owner', '/roadmap');
  await expect(grid(page)).toBeVisible();
  await expect(page.locator('#roadmap-title')).toHaveText('Roadmap');
  for (const name of ['Apollo', 'Borealis', 'Shared work']) {
    await expect(page.getByTestId(/^roadmap-name-/).filter({ hasText: name })).toHaveCount(1);
  }
  // The milestone is a marker on its project's row, with a name.
  await expect(page.getByRole('img', { name: /^Milestone Beta, / })).toBeVisible();

  await page.getByRole('button', { name: 'Weeks', exact: true }).click();
  await expect(page).toHaveURL(/scale=week/);
  await page.getByLabel('Group by').selectOption('team');
  await expect(page).toHaveURL(/group=team/);
  // A project of two teams is listed under both.
  await expect(page.getByTestId(/^roadmap-name-/).filter({ hasText: 'Shared work' })).toHaveCount(
    2,
  );
  await expect(page.getByRole('rowheader', { name: /^ENG/ })).toBeVisible();
  await expect(page.getByRole('rowheader', { name: /^OPS/ })).toBeVisible();

  await page.getByTestId(`roadmap-bar-${apollo}`).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${apollo}$`));
  await expect(page.getByRole('heading', { name: 'Apollo' })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/scale=week/);
  await expect(page).toHaveURL(/group=team/);
  await expect(page.getByRole('button', { name: 'Weeks', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByLabel('Group by')).toHaveValue('team');
  await context.close();
});

test('a guest sees only the projects of their own teams', async ({ browser, baseURL }) => {
  const { borealis } = await makeProjects(browser, baseURL);
  const guest = await person(browser, baseURL, 'guest', '/roadmap');
  await expect(grid(guest.page)).toBeVisible();
  const names = guest.page.getByTestId(/^roadmap-name-/);
  await expect(names.filter({ hasText: 'Apollo' })).toHaveCount(1);
  await expect(names.filter({ hasText: 'Shared work' })).toHaveCount(1);
  await expect(names.filter({ hasText: 'Borealis' })).toHaveCount(0);
  await expect(
    guest.page.getByLabel('Group by').getByRole('option', { name: 'Initiative' }),
  ).toHaveCount(0);
  // The same from the server: the project of a team the guest does not see is not theirs to open.
  const answer = await guest.context.request.get(`/api/w/${workspaceId()}/projects/${borealis}`);
  expect(answer.status()).toBe(404);
  await guest.context.close();
});

test('j and k move between rows and Enter opens the project', async ({ browser, baseURL }) => {
  await makeProjects(browser, baseURL);
  const { page, context } = await person(browser, baseURL, 'owner', '/roadmap');
  await expect(grid(page)).toBeVisible();
  await expect(page.getByTestId(/^roadmap-name-/)).toHaveCount(3);
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await page.keyboard.press('k');
  const active = page.locator('.roadmap-row[data-active="true"]');
  await expect(active).toHaveCount(1);
  // The rows are in order of their start: Apollo (20 days ago), Shared work (5 days ago), Borealis (in 10 days).
  await expect(active.getByTestId(/^roadmap-name-/)).toHaveText('Apollo');
  await page.keyboard.press('ArrowDown');
  await expect(active.getByTestId(/^roadmap-name-/)).toHaveText('Shared work');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Shared work' })).toBeVisible();
  await context.close();
});

test('the screen has no accessibility violation in the light and the dark theme', async ({
  browser,
  baseURL,
}) => {
  await makeProjects(browser, baseURL);
  const { page, context } = await person(browser, baseURL, 'owner', '/roadmap?group=team');
  await expect(grid(page)).toBeVisible();
  await expect(page.getByRole('img', { name: /^Milestone Beta, / })).toBeVisible();
  const source = readFileSync(
    createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
    'utf8',
  );
  await page.addScriptTag({ content: source });
  for (const scheme of ['light', 'dark'] as const) {
    // Reduced motion turns the colour transitions off, so axe reads the settled colours.
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    const violations = await page.evaluate(async () => {
      const axe = (
        window as unknown as {
          axe: {
            run: (
              root: Element,
            ) => Promise<{ violations: { id: string; nodes: { html: string }[] }[] }>;
          };
        }
      ).axe;
      const root = document.querySelector('.roadmap');
      if (!root) throw new Error('no roadmap');
      const result = await axe.run(root);
      return result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 120)}`);
    });
    expect(violations, scheme).toEqual([]);
  }
  await context.close();
});
