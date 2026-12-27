import { expect, test } from '@playwright/test';
import { addSecondWorkspace } from './helpers/second-workspace.ts';
import { openSessionAs } from './helpers/session.ts';

test('a reload stays in the workspace chosen in this tab, and another tab keeps its own', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const second = await addSecondWorkspace(context);
  try {
    const page = await context.newPage();
    await page.goto('/');
    const name = page.getByTestId('workspace-name').first();
    await expect(name).not.toContainText(second.name);
    const first = (await name.textContent()) ?? '';
    await page.getByRole('button', { name: 'Switch workspace' }).click();
    await page.getByText(second.name).click();
    await expect(name).toContainText(second.name);

    await page.reload();
    await expect(name).toContainText(second.name);
    // Another address of the app in the same tab is a new page too.
    await page.goto('/settings');
    await expect(name).toContainText(second.name);

    const other = await context.newPage();
    await other.goto('/');
    await expect(other.getByTestId('workspace-name').first()).toContainText(first);
  } finally {
    await context.close();
    await second.remove();
  }
});
