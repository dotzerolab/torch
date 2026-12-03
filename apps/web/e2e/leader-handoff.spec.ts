import { expect, type Page, test } from '@playwright/test';
import { renameIssue } from './helpers/issues.ts';
import { addSecondWorkspace } from './helpers/second-workspace.ts';
import { openSessionAs } from './helpers/session.ts';
import { countLiveShapeRequests } from './helpers/shapes-in-flight.ts';

/** What a follower tab may take to start asking for its own shapes once the leader tab is gone. */
const TAKEOVER_BUDGET_MS = 3000;

/**
 * Closes the leader tab and waits until a follower asks for its shapes itself. Answers how long that took, from the call
 * to close the leader to the follower's first live request, and says so in the failure when it took longer than the budget.
 */
async function measureTakeover(
  leader: Page,
  followerRequests: { count: () => number },
): Promise<number> {
  const startedAt = Date.now();
  await leader.close();
  while (followerRequests.count() === 0) {
    const elapsed = Date.now() - startedAt;
    if (elapsed > TAKEOVER_BUDGET_MS) {
      throw new Error(
        `no follower took over within ${TAKEOVER_BUDGET_MS} ms (waited ${elapsed} ms)`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const elapsed = Date.now() - startedAt;
  console.log(`takeover-ms ${elapsed}`);
  return elapsed;
}

test('a tab that switched to another workspace does not keep the lock of the first: the other tabs take over', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ baseURL });
  await openSessionAs(context, baseURL, 'owner');
  const second = await addSecondWorkspace(context);
  let other: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  try {
    // The first tab opens first and leads the demo workspace; two more tabs follow it.
    const leader = await context.newPage();
    await leader.goto('/');
    await expect(leader.getByTestId('issue-title-3')).toHaveText('ENG issue 3');
    const switcher = await context.newPage();
    await switcher.goto('/');
    await expect(switcher.getByTestId('issue-title-3')).toHaveText('ENG issue 3');
    const follower = await context.newPage();
    const followerRequests = countLiveShapeRequests(follower);
    await follower.goto('/');
    await expect(follower.getByTestId('issue-title-3')).toHaveText('ENG issue 3');
    expect(followerRequests.count()).toBe(0);

    // One follower leaves the demo workspace for the second one, then the leader tab closes: the waiting lock goes to a
    // tab that no longer shows the workspace unless that tab let go of it when it left.
    await switcher.getByRole('button', { name: 'Switch workspace' }).click();
    await switcher.getByText(second.name).click();
    await expect(switcher.getByTestId('workspace-name').first()).toContainText(second.name);

    // The tab that stayed takes over within 3 s: it starts to ask for its shapes (the tab that left must not have the lock).
    await measureTakeover(leader, followerRequests);

    // The tab on the second workspace goes away before the live check. A browser lets a profile hold about six open
    // connections per origin on HTTP/1.1, and every led workspace keeps four long polls (three of the workspace and the
    // issues of a team): two led workspaces are eight, so one of them would wait for a slot and the check below would
    // measure the connection pool, not the takeover. The lock was already shown to have passed to the follower.
    await switcher.close();

    // The promoted tab stays live: an edit made on another device reaches it.
    other = await browser.newContext({ baseURL });
    await openSessionAs(other, baseURL, 'owner');
    const remote = await other.newPage();
    await remote.goto('/');
    await expect(remote.getByTestId('issue-title-7')).toBeVisible();
    const title = `Handoff ${crypto.randomUUID().slice(0, 8)}`;
    const answered = remote.waitForResponse(
      (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
    );
    await renameIssue(remote, 7, title);
    await answered;
    await expect(follower.getByTestId('issue-title-7')).toHaveText(title, { timeout: 4000 });

    // The other specs read the seeded title.
    const restored = remote.waitForResponse(
      (response) => response.request().method() === 'PATCH' && response.url().includes('/issues/'),
    );
    await renameIssue(remote, 7, 'ENG issue 7');
    await restored;
  } finally {
    await other?.close();
    await context.close();
    await second.remove();
  }
});
