import { expect, type Page, test } from '@playwright/test';
import { createDb } from '../../server/src/db.ts';
import { bulkBar, selectFirst } from './helpers/bulk.ts';
import { restoreDemoIssuesNow, restoreDemoLayoutNow } from './helpers/demo-layout.ts';
import { issueTitle } from './helpers/issues.ts';
import { openSessionAs } from './helpers/session.ts';

// The spec adds a service account to the demo workspace (a guest of ENG, like an integrator's account) and puts the
// layout back afterwards, which also removes it.
test.describe.configure({ mode: 'serial' });
test.beforeAll(restoreDemoLayoutNow);
test.afterAll(async () => {
  await restoreDemoLayoutNow();
  await restoreDemoIssuesNow();
});

const NAME = 'Billing Integrator';

type MemberMessage = {
  key?: string;
  value?: Record<string, unknown>;
  headers?: { operation?: string; control?: string };
};

/**
 * The member rows the sync route holds for the workspace, as a device would end up with them: the first answer of a
 * shape that already exists is its snapshot, and what changed since comes in the log that follows it, so read on to the end.
 */
async function readMembers(page: Page, workspaceId: string): Promise<Record<string, unknown>[]> {
  const rows = new Map<string, Record<string, unknown>>();
  let offset = '-1';
  let handle = '';
  for (let step = 0; step < 50; step += 1) {
    const query = handle ? `offset=${offset}&handle=${handle}` : `offset=${offset}`;
    const res = await page.request.get(`/api/sync/w/${workspaceId}/members?${query}`);
    if (res.status() !== 200) break;
    handle = res.headers()['electric-handle'] ?? handle;
    const next = res.headers()['electric-offset'] ?? offset;
    for (const message of (await res.json()) as MemberMessage[]) {
      if (!message.key) continue;
      if (message.headers?.operation === 'delete') rows.delete(message.key);
      else rows.set(message.key, { ...rows.get(message.key), ...message.value });
    }
    if (next === offset) break;
    offset = next;
  }
  return [...rows.values()];
}

async function addServiceAccount(): Promise<string> {
  const db = createDb(process.env.DATABASE_URL as string);
  try {
    const { rows } = await db.pool.query<{ workspace_id: string }>(
      `with ws as (select id from workspace where slug = 'demo'),
            made as (
              insert into member (id, workspace_id, email, name, handle, role, kind)
              select gen_random_uuid(), ws.id, 'e2e-integrator@service.invalid', $1, 'svc-e2e00001', 'guest', 'service'
                from ws
              returning id, workspace_id
            ),
            seat as (
              insert into team_member (workspace_id, team_id, member_id)
              select made.workspace_id, t.id, made.id
                from made join team t on t.workspace_id = made.workspace_id and t.key = 'ENG'
              returning workspace_id
            )
       select workspace_id from seat`,
      [NAME],
    );
    const workspaceId = rows[0]?.workspace_id;
    if (!workspaceId) throw new Error('the service account was not made');
    return workspaceId;
  } finally {
    await db.close();
  }
}

test('a service account is synced with its kind, and is not offered as an assignee', async ({
  browser,
  baseURL,
}) => {
  const workspaceId = await addServiceAccount();
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const page = await context.newPage();
  await page.goto('/');
  await expect(issueTitle(page, 1)).toBeVisible();

  // The server does send the row, and says what it is (so the next assertion is not true for want of data).
  await expect
    .poll(
      async () => (await readMembers(page, workspaceId)).find((row) => row.name === NAME)?.kind,
      {
        timeout: 15_000,
      },
    )
    .toBe('service');

  // The pickers offer people and never the integrator.
  await selectFirst(page, 1);
  await bulkBar(page).getByRole('button', { name: 'Assignee', exact: true }).click();
  await expect(page.getByRole('option', { name: /^Admin/ })).toBeVisible();
  await expect(page.getByRole('option', { name: new RegExp(NAME) })).toHaveCount(0);
  await context.close();
});
