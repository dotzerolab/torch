// The whole story of a personal token in a real browser: make it in the settings page, use it at /mcp to create an issue,
// see the connected app's name in the history of that issue, revoke it in the page, and the next call is refused.
import { randomBytes } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { openSessionAs } from './helpers/session.ts';

const HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  'MCP-Protocol-Version': '2025-06-18',
};

/** One JSON-RPC call to a tool at /mcp; the answer is read whether the server sends JSON or a single event. */
async function callTool(
  request: APIRequestContext,
  secret: string,
  name: string,
  args: Record<string, unknown>,
) {
  const response = await request.post('/mcp', {
    headers: { ...HEADERS, Authorization: `Bearer ${secret}` },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  const text = await response.text();
  const body = text.trimStart().startsWith('{')
    ? text
    : (text.split('\n').find((line) => line.startsWith('data:')) ?? 'data: {}').slice(5);
  return { status: response.status(), body: body.trim() ? JSON.parse(body) : null };
}

test('a personal token made in the page creates an issue whose history names it, and a revoked token is refused', async ({
  browser,
  baseURL,
  request,
}) => {
  test.setTimeout(90_000);
  const unique = randomBytes(4).toString('hex');
  const tokenName = `E2E script ${unique}`;
  const title = `Made from a script ${unique}`;
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'member');
  const page = await context.newPage();
  await page.goto('/settings/connect-app');

  // 1. Make the token: write is needed to create an issue.
  await page.getByRole('button', { name: 'Create token' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create a personal token' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill(tokenName);
  await dialog.getByRole('checkbox', { name: /Write/ }).check();
  await dialog.getByRole('button', { name: 'Create token' }).click();
  const secret = await dialog.getByTestId('token-secret').inputValue();
  expect(secret).toMatch(/^trchp_[A-Za-z0-9_-]{43}$/);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The list shows the token by its start, never the secret.
  const row = page.getByTestId('tokens').getByRole('listitem').filter({ hasText: tokenName });
  await expect(row).toContainText(secret.slice(0, 10));
  await expect(page.locator('body')).not.toContainText(secret);

  // 2. Use it: create an issue at /mcp.
  const made = await callTool(request, secret, 'issue_create', { team: 'eng', title });
  expect(made.status).toBe(200);
  expect(made.body.result.isError).not.toBe(true);
  const issue = (made.body.result.structuredContent ??
    JSON.parse(made.body.result.content[0].text)) as { ref: string };
  expect(issue.ref).toMatch(/^ENG-\d+$/);

  // 3. The history of the issue says which app did it.
  await page.goto(`/issues/${issue.ref}`);
  await expect(page.getByRole('article', { name: issue.ref })).toBeVisible();
  const created = page.getByTestId('activity-row').first();
  await expect(created).toContainText(`via ${tokenName}`);
  await expect(created).not.toContainText('via mcp');

  // 4. The page counts the use, and the call history lists the tool.
  await page.goto('/settings/connect-app');
  await expect(page.getByTestId('calls')).toContainText('issue_create');

  // 5. Revoke it in the page: the dialog names it, and only then it ends.
  await page.getByRole('button', { name: `Revoke ${tokenName}` }).click();
  const confirm = page.getByRole('dialog', { name: `Revoke “${tokenName}”?` });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Revoke token' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByTestId('tokens').getByRole('listitem').filter({ hasText: tokenName }),
  ).toContainText('Revoked');

  // 6. The next call is refused.
  const refused = await callTool(request, secret, 'issue_create', {
    team: 'eng',
    title: `${title} again`,
  });
  expect(refused.status).toBe(401);
  await context.close();
});
