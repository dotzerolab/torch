import { expect, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { FIRST_SYNC_MS } from './helpers/budgets.ts';
import { persistedRowCount, storageNames, storedWriteCount } from './helpers/device-store.ts';
import { renameIssue } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';
import { demoEmail } from './helpers/sign-in.ts';

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const ISSUE_WRITE = '**/api/w/*/issues/*';
// The first digits of the member id that every device name of a person carries (`MEMBER_TAG_LENGTH` of the web app).
const MEMBER_TAG_LENGTH = 8;

/** What the names of a person's files and databases on the device start with, after the workspace: `-m<tag>`. */
async function memberTag(role: 'owner' | 'admin'): Promise<string> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const found = await db.pool.query<{ id: string }>(
      `select m.id from member m join workspace w on w.id = m.workspace_id
        where w.slug = 'demo' and m.email = $1`,
      [demoEmail(role)],
    );
    const id = found.rows[0]?.id;
    if (!id) throw new Error(`no demo member for ${role}`);
    return id.replaceAll('-', '').slice(0, MEMBER_TAG_LENGTH);
  } finally {
    await db.close();
  }
}

const carries = (names: string[], tag: string) => names.filter((name) => name.includes(`-m${tag}`));

test('a person who signs in on a browser an earlier session left behind finds nothing of that person', async ({
  browser,
  baseURL,
}) => {
  const ownerTag = await memberTag('owner');
  const adminTag = await memberTag('admin');
  const context = await browser.newContext({ baseURL });
  try {
    // The owner opens the workspace, so the device holds the issues, and queues a write that cannot be sent.
    await openSessionAs(context, baseURL, 'owner');
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByTestId('issue-title-1')).toBeVisible();
    await expect
      .poll(() => persistedRowCount(page, workspaceId(), 'issues-'), { timeout: FIRST_SYNC_MS })
      .toBeGreaterThan(0);
    await context.route(ISSUE_WRITE, (route) => route.abort('connectionfailed'));
    await renameIssue(page, 7, `Left behind ${crypto.randomUUID().slice(0, 8)}`);
    await expect.poll(() => storedWriteCount(page, workspaceId())).toBe(1);
    const before = await storageNames(page);
    expect(carries([...before.opfs, ...before.indexedDb], ownerTag).length).toBeGreaterThan(0);

    // The owner's session ends on the server (it expired), and nobody signed out on this browser: nothing was wiped.
    const db = createDb(process.env.DATABASE_URL as string);
    try {
      await db.pool.query(
        `delete from session where member_id = (select m.id from member m join workspace w on w.id = m.workspace_id
                                                  where w.slug = 'demo' and m.email = $1)`,
        [demoEmail('owner')],
      );
    } finally {
      await db.close();
    }

    // The admin signs in on the same browser.
    await context.clearCookies();
    await openSessionAs(context, baseURL, 'admin');
    await page.goto('/');
    await expect(page.getByTestId('issue-title-1')).toBeVisible();

    // Nothing of the owner is left, and the admin's own copy exists.
    await expect
      .poll(
        async () => {
          const names = await storageNames(page);
          const all = [...names.opfs, ...names.indexedDb];
          return { owner: carries(all, ownerTag), admin: carries(all, adminTag).length > 0 };
        },
        { timeout: 10_000 },
      )
      .toEqual({ owner: [], admin: true });
  } finally {
    await context.unroute(ISSUE_WRITE).catch(() => {});
    await context.close();
  }
});
