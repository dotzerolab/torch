// The consent page in a real browser. In-process tests cannot see what a browser does with the page's headers: that
// the form posts with the real origin, that the redirect after Allow or Cancel passes the form-action rule, what an
// address on this computer looks like to it.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { clearMailbox, waitForMessage } from './helpers/mailpit.ts';
import { openSessionAs } from './helpers/session.ts';
import { demoEmail } from './helpers/sign-in.ts';

const REMOTE = 'https://client.example.test/callback';

async function register(
  request: APIRequestContext,
  redirectUris: string[],
  name = 'Example client',
): Promise<string> {
  const res = await request.post('/oauth/register', {
    data: { client_name: name, redirect_uris: redirectUris },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  const verifier = randomBytes(48).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'e2e-state',
    ...extra,
  });
  return `/oauth/authorize?${params}`;
}

/**
 * Runs `action` and returns the address of the request the browser then makes to `target`. The hosts of the clients
 * here do not exist, so the page itself ends in an error; the request is the proof: a browser that blocks the redirect
 * (the form-action rule) makes none.
 */
async function redirectedTo(page: Page, target: RegExp, action: () => Promise<unknown>) {
  const [request] = await Promise.all([page.waitForRequest((r) => target.test(r.url())), action()]);
  return new URL(request.url());
}

const back = (page: Page) => new URL(page.url());

test.describe('the consent page', () => {
  test('Allow lands on the redirect with a code, state and iss', async ({
    page,
    request,
    baseURL,
  }) => {
    const clientId = await register(request, [REMOTE]);
    await openSessionAs(page.context(), baseURL, 'owner');

    await page.goto(authorizeUrl(clientId, REMOTE));
    await expect(page).toHaveURL(/\/oauth\/authorize\/continue\/[\w-]{22}$/);
    await expect(page.getByRole('heading')).toContainText(
      'Example client (unverified) wants to use your',
    );
    await expect(page.getByText('client.example.test')).toBeVisible();
    const allowed = await redirectedTo(page, /^https:\/\/client\.example\.test\/callback\?/, () =>
      page.getByRole('button', { name: 'Allow' }).click(),
    );
    expect(allowed.searchParams.get('code')).toMatch(/^trchc_[\w-]{43}$/);
    expect(allowed.searchParams.get('state')).toBe('e2e-state');
    expect(allowed.searchParams.get('iss')).toBe('http://localhost:23200');
  });

  test('Cancel lands on the redirect with access_denied and state', async ({
    page,
    request,
    baseURL,
  }) => {
    const clientId = await register(request, [REMOTE]);
    await openSessionAs(page.context(), baseURL, 'owner');
    await page.goto(authorizeUrl(clientId, REMOTE));
    const denied = await redirectedTo(page, /^https:\/\/client\.example\.test\/callback\?/, () =>
      page.getByRole('button', { name: 'Cancel' }).click(),
    );
    expect(denied.searchParams.get('error')).toBe('access_denied');
    expect(denied.searchParams.get('state')).toBe('e2e-state');
    expect(denied.searchParams.get('code')).toBeNull();
  });

  test('the consent page cannot be framed', async ({ page, request, baseURL }) => {
    const clientId = await register(request, [REMOTE]);
    await openSessionAs(page.context(), baseURL, 'owner');
    const url = authorizeUrl(clientId, REMOTE);
    await page.goto(url);
    const continuePath = new URL(page.url()).pathname;
    const answer = await page.request.get(continuePath);
    expect(answer.headers()['x-frame-options']).toBe('DENY');
    expect(answer.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(answer.headers()['referrer-policy']).toBe('same-origin');
  });

  test.describe('an app on this computer', () => {
    let server: Server;
    let port = 0;
    const seen: string[] = [];

    test.beforeAll(async () => {
      server = createServer((req, res) => {
        seen.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<p>the app</p>');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    test.afterAll(() => {
      server.closeAllConnections();
      server.close();
    });

    test('a loopback redirect: no host shown, Allow and Cancel reach the app', async ({
      page,
      request,
      baseURL,
    }) => {
      const clientId = await register(request, ['http://127.0.0.1/cb']);
      await openSessionAs(page.context(), baseURL, 'owner');
      const redirect = `http://127.0.0.1:${port}/cb`;

      await page.goto(authorizeUrl(clientId, redirect));
      await expect(page.getByText('an app on this computer')).toBeVisible();
      await expect(page.getByText('127.0.0.1')).toHaveCount(0);
      await page.getByRole('button', { name: 'Allow' }).click();
      await page.waitForURL(new RegExp(`127\\.0\\.0\\.1:${port}/cb\\?`));
      expect(back(page).searchParams.get('code')).toMatch(/^trchc_/);
      expect(seen.at(-1)).toContain('state=e2e-state');

      await page.goto(authorizeUrl(clientId, redirect));
      await page.getByRole('button', { name: 'Cancel' }).click();
      await page.waitForURL(new RegExp(`127\\.0\\.0\\.1:${port}/cb\\?error=access_denied`));
    });

    test('an error found before the person acted goes to a loopback app at once', async ({
      page,
      request,
    }) => {
      const clientId = await register(request, ['http://127.0.0.1/cb']);
      await page.goto(
        authorizeUrl(clientId, `http://127.0.0.1:${port}/cb`, { code_challenge_method: 'plain' }),
      );
      await page.waitForURL(new RegExp(`127\\.0\\.0\\.1:${port}/cb\\?error=invalid_request`));
    });
  });

  test('a [::1] redirect: the form-action rule lets the redirect through', async ({
    page,
    request,
    baseURL,
  }) => {
    const clientId = await register(request, ['http://[::1]/cb']);
    await openSessionAs(page.context(), baseURL, 'owner');
    await page.goto(authorizeUrl(clientId, 'http://[::1]:5599/cb'));
    await expect(page.getByText('an app on this computer')).toBeVisible();
    const allowed = await redirectedTo(page, /^http:\/\/\[::1\]:5599\/cb\?/, () =>
      page.getByRole('button', { name: 'Allow' }).click(),
    );
    expect(allowed.searchParams.get('code')).toMatch(/^trchc_/);
  });

  test('an error before consent for a remote address is a page with a link, not a redirect', async ({
    page,
    request,
  }) => {
    const clientId = await register(request, [REMOTE]);
    await page.goto(authorizeUrl(clientId, REMOTE, { code_challenge_method: 'plain' }));
    await expect(page).toHaveURL(/\/oauth\/authorize\?/);
    const link = page.getByRole('link', { name: 'Back to client.example.test' });
    await expect(link).toBeVisible();
    const href = new URL((await link.getAttribute('href')) ?? '');
    expect(href.searchParams.get('error')).toBe('invalid_request');
    expect(href.searchParams.get('state')).toBe('e2e-state');
  });

  test('signed out: sign in by email, come back to the consent page, Allow', async ({
    page,
    request,
  }) => {
    const clientId = await register(request, [REMOTE]);
    // The outsider: no other spec asks for a link for this address, and a person may ask for only five per quarter hour.
    const email = demoEmail('outsider');

    await page.goto(authorizeUrl(clientId, REMOTE));
    await expect(page).toHaveURL(/\/oauth\/authorize\/continue\//);
    const continuePath = new URL(page.url()).pathname;
    await clearMailbox(email);
    await page.getByRole('link', { name: 'Sign in with email' }).click();
    await expect(page).toHaveURL(
      new RegExp(
        `/login\\?next=${encodeURIComponent(continuePath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      ),
    );
    await page.getByTestId('login-email').fill(email);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-sent')).toBeVisible();

    const message = await waitForMessage(email);
    const link = /https?:\/\/\S+\/auth\/verify#\S+/.exec(message.text)?.[0] ?? '';
    expect(link).toContain('&next=');
    await page.goto(link);
    await page.getByTestId('verify-continue').click();

    // The web app handed the browser to the server's consent page.
    await page.waitForURL(new RegExp(`${continuePath}$`));
    await expect(page.getByRole('heading')).toContainText('wants to use your');
    const allowed = await redirectedTo(page, /^https:\/\/client\.example\.test\/callback\?/, () =>
      page.getByRole('button', { name: 'Allow' }).click(),
    );
    expect(allowed.searchParams.get('code')).toMatch(/^trchc_/);
  });

  test('a way back that is not a continuation is ignored: sign-in ends on the home page', async ({
    page,
  }) => {
    const email = demoEmail('outsider');
    await page.goto('/login?next=//evil.example.test');
    await clearMailbox(email);
    await page.getByTestId('login-email').fill(email);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-sent')).toBeVisible();
    const message = await waitForMessage(email);
    const link = /https?:\/\/\S+\/auth\/verify#\S+/.exec(message.text)?.[0] ?? '';
    expect(link).not.toContain('next=');
    await page.goto(link);
    await page.getByTestId('verify-continue').click();
    await expect(page.getByTestId('workspace-name')).toBeVisible();
  });
});
