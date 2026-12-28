// An app connects, from nothing to nothing, in one story: it registers itself, the person signs in on the way to the
// consent page and allows it, the app trades the code for tokens and calls a tool, and the person disconnects it in the
// settings page. After that neither token works. The parts have their own specs (the consent page, the settings page);
// this one proves they are one chain.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { clearMailbox, waitForMessage } from './helpers/mailpit.ts';
import { demoEmail } from './helpers/sign-in.ts';

/** The app's own listener on this computer: what the browser is sent back to. */
let catcher: Server;
let redirect = '';
const caught: URL[] = [];

test.beforeAll(async () => {
  catcher = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/cb') caught.push(url);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<p>the app</p>');
  });
  await new Promise<void>((resolve) => catcher.listen(0, '127.0.0.1', resolve));
  redirect = `http://127.0.0.1:${(catcher.address() as AddressInfo).port}/cb`;
});
test.afterAll(() => {
  catcher.closeAllConnections();
  catcher.close();
});

test('an app registers, is allowed after sign-in, calls a tool, and stops when disconnected', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const appName = `Example client ${randomBytes(4).toString('hex')}`;
  const form = (fields: Record<string, string>) =>
    fetch(`${baseURL}/oauth/token`, { method: 'POST', body: new URLSearchParams(fields) });
  const me = (access: string) =>
    fetch(`${baseURL}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
        Authorization: `Bearer ${access}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'me', arguments: {} },
      }),
    });

  // 1. The app registers itself and makes its own proof key.
  const registered = await fetch(`${baseURL}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: appName, redirect_uris: ['http://127.0.0.1/cb'] }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(12).toString('base64url');

  // 2. Signed out, the person is asked to sign in and is brought back. (The guest: no other spec asks for many links
  // for this address, and a person may ask for only five per quarter hour.)
  const email = demoEmail('guest');
  await page.goto(
    `/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      scope: 'read',
    })}`,
  );
  await expect(page).toHaveURL(/\/oauth\/authorize\/continue\//);
  const continuePath = new URL(page.url()).pathname;
  await clearMailbox(email);
  await page.getByRole('link', { name: 'Sign in with email' }).click();
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('login-sent')).toBeVisible();
  const message = await waitForMessage(email);
  await page.goto(/https?:\/\/\S+\/auth\/verify#\S+/.exec(message.text)?.[0] ?? '');
  await page.getByTestId('verify-continue').click();
  await page.waitForURL(new RegExp(`${continuePath}$`));

  // 3. The consent page names the app, says nobody checked the name, and where the answer goes. Allow.
  await expect(page.getByRole('heading')).toContainText(
    `${appName} (unverified) wants to use your`,
  );
  await expect(page.getByText('an app on this computer')).toBeVisible();
  await page.getByRole('button', { name: 'Allow' }).click();
  await page.waitForURL(/127\.0\.0\.1:\d+\/cb\?/);
  const answer = caught.at(-1)?.searchParams;
  expect(answer?.get('state')).toBe(state);
  expect(answer?.get('iss')).toBe(baseURL);
  expect(answer?.get('code')).toMatch(/^trchc_[\w-]{43}$/);

  // 4. The code becomes tokens, the access token calls a tool, the refresh token renews them.
  const exchanged = await form({
    grant_type: 'authorization_code',
    code: answer?.get('code') ?? '',
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: redirect,
  });
  expect(exchanged.status).toBe(200);
  const first = (await exchanged.json()) as { access_token: string; refresh_token: string };
  const called = await me(first.access_token);
  expect(called.status).toBe(200);
  expect(await called.text()).toContain(email);
  const renewed = await form({
    grant_type: 'refresh_token',
    refresh_token: first.refresh_token,
    client_id: clientId,
  });
  expect(renewed.status).toBe(200);
  const second = (await renewed.json()) as { access_token: string; refresh_token: string };

  // 5. The person disconnects the app in the settings page.
  await page.goto('/settings/connect-app');
  const connections = page.getByTestId('connections');
  await connections.getByRole('button', { name: `Disconnect ${appName}` }).click();
  await page.getByTestId('confirm-end').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(connections.getByRole('listitem').filter({ hasText: appName })).toContainText(
    'Disconnected',
  );

  // 6. Nothing the app holds works any more.
  const refused = await form({
    grant_type: 'refresh_token',
    refresh_token: second.refresh_token,
    client_id: clientId,
  });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: 'invalid_grant' });
  expect((await me(second.access_token)).status).toBe(401);
});
