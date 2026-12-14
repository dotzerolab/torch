import { expect, test } from '@playwright/test';
import { issueCount, issueTitle } from './helpers/issues.ts';
import { clearProjects, createProjectAs, teamIdOf } from './helpers/projects.ts';
import { openSessionAs } from './helpers/session.ts';
import { signInAs } from './helpers/sign-in.ts';

const workspaceId = () => process.env.E2E_DEMO_WORKSPACE_ID as string;
const opsTeamId = () => process.env.E2E_DEMO_OPS_TEAM_ID as string;

test('guest sees ENG only', async ({ page }) => {
  await signInAs(page, 'guest');

  await expect(page.getByTestId('team-ENG')).toBeVisible();
  await expect(page.getByTestId('team-OPS')).toHaveCount(0);
  await expect(issueTitle(page, 1)).toHaveText('ENG issue 1');
  await expect.poll(() => issueCount(page)).toBe(50);
});

test('guest request to the OPS issues shape answers 404', async ({ page }) => {
  await signInAs(page, 'guest');
  const base = `/api/sync/w/${workspaceId()}/teams`;

  const ops = await page.request.get(`${base}/${opsTeamId()}/issues?offset=-1`);
  const unknown = await page.request.get(
    `${base}/00000000-0000-4000-8000-000000000000/issues?offset=-1`,
  );

  expect(ops.status()).toBe(404);
  // Same answer as for a team that does not exist: nothing confirms that OPS is there.
  expect(await ops.text()).toBe(await unknown.text());
});

test.describe('a project of a private team only', () => {
  test.afterAll(clearProjects);

  test('never appears for a member outside the team: not in the list, not by address, not in an initiative', async ({
    browser,
    baseURL,
  }) => {
    await clearProjects();
    const owner = await browser.newContext({ baseURL });
    await openSessionAs(owner, baseURL, 'owner');
    const projectId = await createProjectAs(owner, baseURL, {
      name: 'Secret ops plan',
      teamIds: [await teamIdOf('OPS')],
    });
    const initiative = await owner.request.post(`/api/w/${workspaceId()}/initiatives`, {
      data: { name: 'Quarter goals' },
      headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' },
    });
    expect(initiative.status()).toBe(201);
    const initiativeId = ((await initiative.json()) as { initiative: { id: string } }).initiative
      .id;
    const linked = await owner.request.put(
      `/api/w/${workspaceId()}/initiatives/${initiativeId}/projects`,
      {
        data: { projectIds: [projectId] },
        headers: { 'idempotency-key': crypto.randomUUID(), origin: baseURL ?? '' },
      },
    );
    expect(linked.status()).toBe(200);
    await owner.close();

    // The outsider is a member of no team at all.
    const outsider = await browser.newContext({ baseURL });
    await openSessionAs(outsider, baseURL, 'outsider');
    const page = await outsider.newPage();
    try {
      await page.goto('/projects');
      await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
      await expect(page.getByText('Secret ops plan')).toHaveCount(0);
      await page.goto(`/projects/${projectId}`);
      await expect(page.getByText('This project is not available.')).toBeVisible();
      const direct = await outsider.request.get(`/api/w/${workspaceId()}/projects/${projectId}`);
      expect(direct.status()).toBe(404);

      // The initiative exists for them, with no project in it and nothing counted.
      await page.goto(`/initiatives/${initiativeId}`);
      await expect(page.getByRole('heading', { name: 'Quarter goals' })).toBeVisible();
      await expect(page.getByText('Secret ops plan')).toHaveCount(0);
      await expect(page.getByText('0 projects')).toBeVisible();
    } finally {
      await outsider.close();
    }
  });
});
