// The Italian sweep, in a real browser: every screen the P1g work added or touched, opened with an Italian browser, must
// speak Italian. No screen may ask for a key the catalog lacks (the page logs `i18n: unknown key` once per key), none may
// show a catalog key where text belongs, and the page language follows the browser. The unit checks (`pnpm i18n:check`
// and `i18n-hardcoded.test.ts`) read the source; this reads what the person sees.
import { type Browser, expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { restoreDemoIssuesNow, restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { openSessionAs } from './helpers/session.ts';

test.use({ locale: 'it-IT' });
test.describe.configure({ mode: 'serial' });
test.beforeEach(restoreDemoIssuesNow);
test.afterAll(async () => {
  await restoreDemoIssuesNow();
  await restoreDemoLayoutNow();
});

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;

/** A catalog key as text: `settings.nav.teams`, `issue.priority.0`. No sentence, name or address looks like one. */
const RAW_KEY = /^[a-z]+(\.[a-zA-Z0-9]+)+$/;

type Watched = { page: Page; warnings: string[] };

async function ownerPage(browser: Browser, baseURL: string | undefined, path: string) {
  const context = await browser.newContext({ baseURL, locale: 'it-IT' });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  const warnings: string[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (text.startsWith('i18n: unknown key')) warnings.push(text);
  });
  await page.goto(path);
  return { context, page, warnings };
}

/** The text nodes on screen that read as a catalog key, outside code samples and the person's own content. */
async function rawKeys(page: Page): Promise<string[]> {
  return page.evaluate((source) => {
    const pattern = new RegExp(source);
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim() ?? '';
      const parent = node.parentElement;
      if (!text || !parent || parent.closest('code, pre, kbd, script, style')) continue;
      if (parent.getClientRects().length === 0) continue;
      if (pattern.test(text)) found.push(text);
    }
    return found;
  }, RAW_KEY.source);
}

async function expectItalian({ page, warnings }: Watched, where: string) {
  await expect(page.locator('html'), where).toHaveAttribute('lang', 'it');
  expect(await rawKeys(page), `${where}: text that is a catalog key`).toEqual([]);
  expect(warnings, `${where}: keys the catalog lacks`).toEqual([]);
}

async function seedTemplate(): Promise<void> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const team = await db.pool.query<{ id: string }>(
      `select id from team where workspace_id = $1 and key = 'ENG'`,
      [workspaceId()],
    );
    const teamId = team.rows[0]?.id;
    if (!teamId) throw new Error('no ENG team in the demo workspace');
    await db.pool.query(`delete from issue_template where workspace_id = $1 and team_id = $2`, [
      workspaceId(),
      teamId,
    ]);
    await db.pool.query(
      `insert into issue_template (workspace_id, team_id, name, fields)
       values ($1, $2, 'Segnalazione di errore', $3::jsonb)`,
      [workspaceId(), teamId, JSON.stringify({ priority: 2, description: 'Passi per riprodurlo' })],
    );
  } finally {
    await db.close();
  }
}

test('the list, the board and an issue speak Italian', async ({ browser, baseURL }) => {
  const watched = await ownerPage(browser, baseURL, '/teams/ENG');
  await expect(watched.page.getByTestId('issue-title-3')).toBeVisible();
  await expectItalian(watched, 'list');

  await watched.page.goto('/teams/ENG?layout=board');
  await expect(watched.page.locator('[data-testid^="column-"]').first()).toBeVisible();
  await expectItalian(watched, 'board');

  await watched.page.goto('/issues/ENG-3');
  await expect(watched.page.getByRole('heading', { level: 1 })).toBeVisible();
  await expectItalian(watched, 'issue');
  await watched.context.close();
});

test('the new issue dialog speaks Italian with the template picker and the editor menus open', async ({
  browser,
  baseURL,
}) => {
  await seedTemplate();
  const watched = await ownerPage(browser, baseURL, '/teams/ENG');
  const { page } = watched;
  await expect(page.getByTestId('issue-title-3')).toBeVisible();
  await page.getByTestId('create-issue').click();
  const dialog = page.getByRole('dialog', { name: 'Nuova issue in Engineering' });
  await expect(dialog).toBeVisible();

  // The template picker, open.
  await dialog.getByRole('combobox', { name: 'Modello' }).click();
  await expect(page.getByRole('option', { name: 'Segnalazione di errore' })).toBeVisible();
  await expectItalian(watched, 'template picker');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();

  // The three menus of the editor, one after the other.
  const description = dialog.getByRole('textbox', { name: 'Descrizione' });
  for (const trigger of ['/', '@', '#']) {
    await description.click();
    await description.fill('');
    await page.keyboard.type(trigger);
    await expect(page.getByRole('listbox')).toBeVisible();
    await expectItalian(watched, `editor menu ${trigger}`);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
  }

  // The preview tab and the template naming row.
  await description.fill('Un **titolo**');
  await dialog.getByRole('tab', { name: 'Anteprima' }).click();
  await expectItalian(watched, 'editor preview');
  await dialog.getByRole('tab', { name: 'Scrivi' }).click();
  await dialog.getByRole('button', { name: 'Salva come modello' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Nome del modello' })).toBeVisible();
  await expectItalian(watched, 'template naming');
  await watched.context.close();
});

test('every tab of Settings, Templates included, speaks Italian', async ({ browser, baseURL }) => {
  await seedTemplate();
  const watched = await ownerPage(browser, baseURL, '/settings/profile');
  const { page } = watched;
  const tabs = page.locator('[data-testid^="settings-tab-"]');
  await expect(tabs.first()).toBeVisible();
  const ids = (
    await tabs.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-testid')),
    )
  ).map((testId) => (testId as string).replace('settings-tab-', ''));
  expect(ids).toContain('templates');

  for (const id of ids) {
    await page.getByTestId(`settings-tab-${id}`).click();
    await expect(page.getByTestId(`settings-tab-${id}`)).toHaveAttribute('aria-current', 'page');
    await expectItalian(watched, `settings ${id}`);
  }
  await watched.context.close();
});

test('the palette and the shortcut help speak Italian', async ({ browser, baseURL }) => {
  const watched = await ownerPage(browser, baseURL, '/teams/ENG');
  const { page } = watched;
  await expect(page.getByTestId('issue-title-3')).toBeVisible();

  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog', { name: 'Cerca' })).toBeVisible();
  await expect(page.getByRole('combobox')).toBeFocused();
  await expectItalian(watched, 'palette');
  await page.keyboard.type('modelli');
  await expect(page.getByRole('option').first()).toBeVisible();
  await expectItalian(watched, 'palette with a query');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Cerca' })).toHaveCount(0);

  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: 'Scorciatoie da tastiera' })).toBeVisible();
  await expectItalian(watched, 'shortcut help');
  await watched.context.close();
});
