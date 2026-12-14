// Cycles, end to end: an admin turns cycles on for a team (Europe/Rome, weekly, Monday) in its settings, the scheduler's
// tick is run by hand at the instants the spec picks, the list shows the running cycle, an issue is put in it, the clock
// passes the end of the cycle and the issue is in the next one with the history saying the system moved it, the detail
// shows the charts, and running the same tick again changes nothing.
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  clearCycleHistory,
  clearEngCycles,
  engSettings,
  resetEngSettings,
  rows,
  runningWindow,
  tickAt,
} from './helpers/cycle-clock.ts';
import { restoreDemoIssuesNow } from './helpers/demo-layout.ts';
import { openSessionAs } from './helpers/session.ts';

test.describe.configure({ mode: 'serial' });

async function cleanUp() {
  await restoreDemoIssuesNow();
  await resetEngSettings();
  await clearCycleHistory();
}
test.beforeAll(cleanUp);
test.afterAll(cleanUp);

async function personPage(browser: Browser, baseURL: string | undefined, path: string) {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'admin');
  const page = await context.newPage();
  await page.goto(path);
  return { context, page };
}

const cycleId = async (number: number) =>
  (
    await rows<{ id: string }>(
      `select c.id from cycle c join team t on t.id = c.team_id join workspace w on w.id = c.workspace_id
        where w.slug = 'demo' and t.key = 'ENG' and c.number = $1`,
      [number],
    )
  )[0]?.id as string;

const issueState = async () =>
  (
    await rows<{ cycle_id: string | null; activity: string }>(
      `select i.cycle_id,
              (select count(*) from issue_activity a where a.issue_id = i.id and a.client = 'system')::text as activity
         from issue i join team t on t.id = i.team_id join workspace w on w.id = i.workspace_id
        where w.slug = 'demo' and t.key = 'ENG' and i.number = 1`,
    )
  )[0] as { cycle_id: string | null; activity: string };

async function turnCyclesOn(page: Page) {
  await page.getByTestId('team-settings-open-ENG').click();
  const dialog = page.getByRole('dialog', { name: 'Settings of Engineering' });
  await dialog.getByRole('switch', { name: 'Cycles' }).check();
  // One week per cycle, starting Monday at midnight (the dialog's own defaults for the day and the time).
  await dialog.getByRole('combobox', { name: 'Cycle length' }).click();
  await page.getByRole('option', { name: '1 week', exact: true }).click();
  const zone = dialog.getByRole('combobox', { name: 'Time zone' });
  await zone.fill('Rome');
  await page.getByRole('option', { name: 'Europe/Rome', exact: true }).click();
  await expect(zone).toHaveValue('Europe/Rome');
  // The preview names three windows of the team's calendar.
  await expect(dialog.getByTestId('cycle-preview').getByRole('listitem')).toHaveCount(3);
  await dialog.getByTestId('team-settings-save').click();
  await expect(dialog).toHaveCount(0);
}

test('an admin enables cycles, the clock passes the end of the running cycle and its issue moves on by itself', async ({
  browser,
  baseURL,
}) => {
  const { context, page } = await personPage(browser, baseURL, '/settings/teams');
  await turnCyclesOn(page);

  // The settings reached the server.
  const settings = await engSettings();
  expect(settings).toMatchObject({
    enabled: true,
    timezone: 'Europe/Rome',
    weeks: 1,
    startWeekday: 1,
    startMinute: 0,
  });

  // The stack's scheduler may have planned windows of its own since the switch; the spec plans the ones it needs: the
  // running cycle began on the last Monday and ends on the next one, and `tickAt` is the only clock from here on.
  await clearEngCycles();
  const { starts, ends } = runningWindow(settings);
  await tickAt(new Date(starts.getTime() - 1)); // plans the windows, nothing has started
  const started = await tickAt(new Date(starts.getTime() + 60 * 60 * 1000));
  expect(started.started).toBe(1);

  // The list: the running cycle first, in its own section, with the team's dates (not the browser's).
  // Through the sidebar, which shows the link once the team's switch has synced (a reload straight after the switch could
  // still read the device's older copy of the team).
  await page.getByRole('link', { name: 'Cycles', exact: true }).click();
  await expect(page).toHaveURL(/\/teams\/ENG\/cycles$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Engineering · Cycles' })).toBeVisible();
  const first = page.getByTestId('cycle-card-1');
  await expect(first).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Active' })).toBeVisible();
  await expect(page.getByTestId(/^cycle-card-/).first()).toHaveAttribute(
    'data-testid',
    'cycle-card-1',
  );
  const day = (instant: Date) =>
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'Europe/Rome' }).format(instant);
  await expect(first).toContainText(`${day(starts)} – ${day(ends)}`);

  // An issue goes into the running cycle from its page.
  await page.goto('/issues/ENG-1');
  const cycle = page
    .getByRole('group', { name: 'Properties' })
    .getByRole('button', { name: 'Cycle' });
  await cycle.click();
  const answered = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
  );
  await page.getByRole('option', { name: /^Cycle 1/ }).click();
  expect((await answered).status()).toBe(200);
  expect((await issueState()).cycle_id).toBe(await cycleId(1));

  // The clock passes the end: the cycle closes, the next one starts and the unfinished issue moves, written by the system.
  const closed = await tickAt(ends);
  expect(closed).toMatchObject({ closed: 1, rolledOver: 1 });
  const next = await cycleId(2);
  expect(await issueState()).toEqual({ cycle_id: next, activity: '1' });

  await page.goto('/issues/ENG-1');
  await expect(
    page.getByRole('group', { name: 'Properties' }).getByRole('button', { name: 'Cycle' }),
  ).toContainText('Cycle 2');
  await expect(page.getByTestId('activity-row').filter({ hasText: 'via system' })).toHaveCount(1);

  // The list now has Cycle 2 running and Cycle 1 completed.
  await page.goto('/teams/ENG/cycles');
  await expect(page.getByTestId(/^cycle-card-/).first()).toHaveAttribute(
    'data-testid',
    'cycle-card-2',
  );
  await expect(page.getByRole('heading', { name: 'Completed' })).toBeVisible();
  await expect(page.getByTestId('cycle-card-1')).toBeVisible();

  // The detail of the new cycle: the issue is in it; its first day has not ended, so there are no numbers to draw yet.
  await page.getByTestId('cycle-card-2').getByRole('link').click();
  await expect(page).toHaveURL(/\/teams\/ENG\/cycles\/2$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Cycle 2' })).toBeVisible();
  await expect(page.getByTestId('issue-title-1')).toBeVisible();
  await expect(page.getByText('No numbers yet')).toBeVisible();

  // The detail of the cycle that closed: every one of its days was recorded, so both charts are drawn, with their text.
  await page.goto('/teams/ENG/cycles/1');
  await expect(page.getByRole('heading', { level: 1, name: 'Cycle 1' })).toBeVisible();
  await expect(page.getByRole('figure')).toHaveCount(2);
  await expect(page.getByRole('figure').first().getByRole('img')).toHaveAccessibleName(
    /started at \d+ (points|issues)/,
  );
  await page.getByRole('button', { name: 'Show data table' }).first().click();
  await expect(page.getByRole('table').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Complete cycle' })).toHaveCount(0);

  // Running the same tick again changes nothing.
  const again = await tickAt(ends);
  expect(again).toMatchObject({ started: 0, closed: 0, created: 0, rolledOver: 0 });
  expect(await issueState()).toEqual({ cycle_id: next, activity: '1' });
  await context.close();
});
