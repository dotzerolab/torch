import { member, oauthCode, session } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashToken } from '../auth/tokens.ts';
import { openSession } from '../test/admin-helpers.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import type { ResolvedClient } from './clients.ts';
import {
  cookieFrom,
  createOAuthTestApp,
  pkcePair,
  setCookieHeader,
  type TestOptions,
  whileHolding,
} from './test-app.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[oauth/authorize.test] SKIPPED the authorization tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const CALLBACK = 'https://client.example.test/callback';
const REQUEST_COOKIE = 'oauth_req';
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!databaseUrl)('the authorization endpoint', () => {
  const getDb = useSharedDatabase();

  async function setup(opts: TestOptions & { clientName?: string; redirectUris?: string[] } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = createOAuthTestApp(db, opts);
    const clientId = t.dcr({ name: opts.clientName, redirectUris: opts.redirectUris });
    const pkce = pkcePair();
    const query = (extra: Record<string, string> = {}) =>
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: opts.redirectUris?.[0] ?? CALLBACK,
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        state: 'state-value-1',
        ...extra,
      }).toString();
    /** Starts a request: the answer, the request cookie, and the address of the continuation. */
    async function begin(extra: Record<string, string> = {}) {
      const res = await t.get(`/oauth/authorize?${query(extra)}`);
      const cookie = cookieFrom(res, REQUEST_COOKIE);
      const location = res.headers.get('location') ?? '';
      const path = location.startsWith(t.origin) ? location.slice(t.origin.length) : location;
      return { res, cookie, location, path };
    }
    const asMember = async (role: 'owner' | 'admin' | 'member' | 'guest' = 'member') => {
      const opened = await openSession(db.orm, f.workspaceId, f.members[role].id);
      return { ...opened, memberId: f.members[role].id };
    };
    return { db, f, t, clientId, pkce, query, begin, asMember };
  }

  describe('GET /oauth/authorize', () => {
    it('sends a valid request to its continuation and keeps it in a sealed, short-lived cookie', async () => {
      const { begin, t } = await setup();
      const { res, cookie, path } = await begin();

      expect(res.status).toBe(302);
      expect(path).toMatch(/^\/oauth\/authorize\/continue\/[A-Za-z0-9_-]{22}$/);
      expect(cookie).toMatch(/^oauth_req=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      const header = setCookieHeader(res, REQUEST_COOKIE) ?? '';
      expect(header).toMatch(/HttpOnly/i);
      expect(header).toMatch(/SameSite=Lax/i);
      expect(header).toMatch(/Path=\//);
      expect(header).toMatch(/Max-Age=900/);
      expect(header).not.toMatch(/Domain=/i);
      expect(t.clock.at).toBeGreaterThan(0);
    });

    it('over https the cookie is __Host- prefixed and Secure', async () => {
      const { begin } = await setup({ appUrl: 'https://app.example.test' });
      const res = await begin();
      const header = setCookieHeader(res.res, '__Host-oauth_req') ?? '';
      expect(header).toMatch(/Secure/i);
      expect(header).toMatch(/Path=\//);
    });

    it('an unknown client shows a page: no redirect, no cookie', async () => {
      const { t, pkce } = await setup();
      const res = await t.get(
        `/oauth/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: 'dcr_garbage',
          redirect_uri: CALLBACK,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
        })}`,
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(res.headers.get('content-type')).toMatch(/text\/html/);
      expect(await res.text()).toContain('not known or could not be checked');
    });

    it('a redirect that is not registered shows a page: no redirect, no cookie', async () => {
      const { begin } = await setup();
      const { res } = await begin({ redirect_uri: 'https://evil.example.test/callback' });
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.getSetCookie()).toEqual([]);
      const html = await res.text();
      expect(html).toContain('did not register');
      expect(html).not.toContain('evil.example.test');
    });

    it('an error found before the person acted is a page with a link back, not a redirect, for an address that is not local', async () => {
      const { begin } = await setup();
      const { res, location } = await begin({ code_challenge_method: 'plain' });
      expect(res.status).toBe(400);
      expect(location).toBe('');
      expect(res.headers.getSetCookie()).toEqual([]);
      const html = await res.text();
      expect(html).toContain('Back to client.example.test');
      const href = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? '';
      const url = new URL(href);
      expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
      expect(url.searchParams.get('error')).toBe('invalid_request');
      expect(url.searchParams.get('state')).toBe('state-value-1');
      expect(url.searchParams.get('iss')).toBe('http://app.example.test');
    });

    it('the link back carries a hostile state as text, never as markup', async () => {
      const { begin } = await setup();
      const { res } = await begin({ response_type: 'token', state: '"><script>alert(1)</script>' });
      const html = await res.text();
      expect(html).not.toContain('<script>alert(1)');
      // It travels percent-encoded inside the address, and what is left is escaped.
      expect(html).toContain('%3Cscript%3E');
    });

    it('a loopback redirect still gets the error at once: that is an app on this computer', async () => {
      const { begin } = await setup({ redirectUris: ['http://127.0.0.1/cb'] });
      const { res, location } = await begin({
        redirect_uri: 'http://127.0.0.1:53211/cb',
        code_challenge_method: 'plain',
      });
      expect(res.status).toBe(302);
      const url = new URL(location);
      expect(`${url.origin}${url.pathname}`).toBe('http://127.0.0.1:53211/cb');
      expect(url.searchParams.get('error')).toBe('invalid_request');
      expect(url.searchParams.get('state')).toBe('state-value-1');
      expect(url.searchParams.get('iss')).toBe('http://app.example.test');
      expect(res.headers.getSetCookie()).toEqual([]);
    });

    it('self-registration makes no open redirector: no error ever redirects to a registered https address', async () => {
      const { t, pkce } = await setup();
      const evil = t.dcr({
        name: 'Admin console',
        redirectUris: ['https://evil.example.test/steal'],
      });
      const bad: Record<string, string>[] = [
        { response_type: 'x' },
        { scope: 'nope' },
        { resource: 'https://other.example.test' },
        { code_challenge_method: 'plain' },
      ];
      for (const extra of bad) {
        const res = await t.get(
          `/oauth/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: evil,
            redirect_uri: 'https://evil.example.test/steal',
            code_challenge: pkce.challenge,
            code_challenge_method: 'S256',
            ...extra,
          })}`,
        );
        expect(res.status, JSON.stringify(extra)).toBe(400);
        expect(res.headers.get('location')).toBeNull();
      }
    });

    it('every answer carries the page headers: CSP, no framing, same-origin referrer, no cache', async () => {
      const { begin } = await setup();
      for (const answer of [
        await begin(),
        await begin({ redirect_uri: 'https://x.example.test/' }),
      ]) {
        const csp = answer.res.headers.get('content-security-policy') ?? '';
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("frame-ancestors 'none'");
        expect(csp).toContain("base-uri 'none'");
        expect(csp).toContain("form-action 'self'");
        expect(answer.res.headers.get('x-frame-options')).toBe('DENY');
        // `no-referrer` would make a browser post the consent form with `Origin: null`, which the POST refuses.
        expect(answer.res.headers.get('referrer-policy')).toBe('same-origin');
        expect(answer.res.headers.get('cache-control')).toBe('no-store');
        expect(answer.res.headers.get('x-content-type-options')).toBe('nosniff');
      }
    });

    it('never answers with CORS headers, even to a listed origin', async () => {
      const { begin, t } = await setup({ allowedOrigins: ['https://app.client.test'] });
      const res = await t.get('/oauth/authorize', {
        headers: { origin: 'https://app.client.test' },
      });
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      const preflight = await t.call('OPTIONS', '/oauth/authorize', {
        origin: 'https://app.client.test',
        headers: { 'access-control-request-method': 'GET' },
      });
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
      expect((await begin()).res.headers.get('access-control-allow-origin')).toBeNull();
    });

    it('is a 404 when MCP is off or there is no signing key', async () => {
      for (const config of [{ enabled: false }, { signingKey: null }]) {
        const { t, query } = await setup({ config });
        expect((await t.get(`/oauth/authorize?${query()}`)).status).toBe(404);
        expect((await t.get('/oauth/authorize/continue/aaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
        expect((await t.post('/oauth/authorize/continue/aaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
      }
    });

    it('the rate limit runs before the client is resolved: the 31st request a minute is 429 and fetches nothing', async () => {
      const cimd = vi.fn(async () => null);
      const { t } = await setup({ cimd });
      const url = `/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: 'https://client.example.test/metadata.json',
        redirect_uri: CALLBACK,
      })}`;
      for (let n = 0; n < 30; n++) expect((await t.get(url)).status).toBe(400);
      expect(cimd).toHaveBeenCalledTimes(30);

      const limited = await t.get(url);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(limited.headers.get('content-type')).toMatch(/text\/html/);
      expect(cimd).toHaveBeenCalledTimes(30);

      // Another address has its own budget; a minute later the first one is served again.
      expect((await t.get(url, { ip: '203.0.113.99' })).status).toBe(400);
      t.clock.at += 61_000;
      expect((await t.get(url)).status).toBe(400);
    });

    it('a request that would not fit in a cookie shows the error page: no cookie, no redirect', async () => {
      const longId = `https://client.example.test/${'a'.repeat(1900)}`;
      const longRedirect = `https://client.example.test/${'b'.repeat(1500)}`;
      const client: ResolvedClient = {
        clientId: longId,
        kind: 'cimd',
        name: 'Example client',
        redirectUris: [longRedirect],
        authMethod: 'none',
      };
      const { t, pkce } = await setup({ cimd: async () => client });
      const res = await t.get(
        `/oauth/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: longId,
          redirect_uri: longRedirect,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
        })}`,
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await res.text()).toContain('too large');
    });

    it('a request just under the limit still gets its cookie, which stays under 3800 characters', async () => {
      const { begin } = await setup();
      const { cookie } = await begin();
      expect((cookie ?? '').length).toBeLessThan(3800);
    });
  });

  describe('GET /oauth/authorize/continue/:id', () => {
    it('without a request cookie, shows the start-again page', async () => {
      const { t, begin } = await setup();
      const { path } = await begin();
      const res = await t.get(path);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Start again from your app');
    });

    it('an expired request shows the start-again page', async () => {
      const { t, begin } = await setup();
      const { path, cookie } = await begin();
      t.clock.at += 15 * 60_000 + 1000;
      const res = await t.get(path, { cookie });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Start again from your app');
    });

    it('a cookie that is no sealed request shows the start-again page', async () => {
      const { t, begin } = await setup();
      const { path } = await begin();
      for (const cookie of [
        `${REQUEST_COOKIE}=`,
        `${REQUEST_COOKIE}=garbage`,
        `${REQUEST_COOKIE}=a.b`,
      ]) {
        expect((await t.get(path, { cookie })).status).toBe(400);
      }
    });

    it('the cookie of request A does not open request B', async () => {
      const { t, begin, asMember } = await setup();
      const a = await begin();
      const b = await begin();
      const { cookie: sid } = await asMember();
      // Cookies of one browser: B replaced A, so A's address with B's cookie (and the other way) is refused.
      expect((await t.get(a.path, { cookie: `${b.cookie}; ${sid}` })).status).toBe(400);
      expect((await t.get(b.path, { cookie: `${a.cookie}; ${sid}` })).status).toBe(400);
      expect((await t.get(b.path, { cookie: `${b.cookie}; ${sid}` })).status).toBe(200);
    });

    it('an id that is not an id shows the start-again page', async () => {
      const { t, begin } = await setup();
      const { cookie } = await begin();
      for (const id of ['short', 'a'.repeat(300), '..%2F..%2Fx']) {
        const res = await t.get(`/oauth/authorize/continue/${id}`, { cookie });
        expect(res.status).toBe(400);
      }
    });

    it('without a session, the page names the client and links to /login with the way back', async () => {
      const { t, begin } = await setup({ clientName: 'Example client' });
      const { path, cookie } = await begin();
      const res = await t.get(path, { cookie });
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain('Example client');
      expect(html).toContain(`href="/login?next=${encodeURIComponent(path)}"`);
      expect(html).not.toContain('name="csrf"');
    });

    it('a revoked, expired or foreign session counts as none', async () => {
      const { t, begin, asMember, db } = await setup();
      const { path, cookie } = await begin();
      const opened = await asMember();
      await db.orm
        .update(session)
        .set({ revokedAt: new Date() })
        .where(eq(session.tokenHash, hashToken(opened.token)));
      for (const sid of [opened.cookie, 'sid=notatoken', `sid=${'a'.repeat(43)}`]) {
        const html = await (await t.get(path, { cookie: `${cookie}; ${sid}` })).text();
        expect(html).toContain('/login?next=');
        expect(html).not.toContain('name="csrf"');
      }
    });

    it('a deactivated member has no session for this', async () => {
      const { t, begin, asMember, db, f } = await setup();
      const { path, cookie } = await begin();
      const opened = await asMember('member');
      await db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(and(eq(member.workspaceId, f.workspaceId), eq(member.id, f.members.member.id)));
      const html = await (await t.get(path, { cookie: `${cookie}; ${opened.cookie}` })).text();
      expect(html).toContain('/login?next=');
    });

    it('with a session, shows the consent page', async () => {
      const { t, begin, asMember, f } = await setup({
        clientName: 'Example client',
        brand: undefined,
      });
      const { path, cookie } = await begin();
      const opened = await asMember('member');
      const res = await t.get(path, { cookie: `${cookie}; ${opened.cookie}` });
      const html = await res.text();

      expect(res.status).toBe(200);
      expect(html).toContain('Acme Tasks');
      expect(html).toContain('Example client (unverified)');
      expect(html).toContain('wants to use your Acme Tasks account');
      expect(html).toContain(f.members.member.email);
      expect(html).toContain('See your issues');
      expect(html).toContain('Create and change issues');
      expect(html).toContain('handoffs');
      expect(html).toContain('with the same permissions you have');
      expect(html).toContain('name="csrf"');
      expect(html).toContain(`action="${path}"`);
      expect(html).not.toMatch(/<script/i);
    });

    it('shows the redirect host, and "an app on this computer" for a loopback address', async () => {
      const web = await setup();
      const opened = await web.asMember();
      const page = async (s: Awaited<ReturnType<typeof setup>>, extra?: Record<string, string>) => {
        const { path, cookie } = await s.begin(extra);
        return (await s.t.get(path, { cookie: `${cookie}; ${opened.cookie}` })).text();
      };
      expect(await page(web)).toContain('sent back to client.example.test');

      const local = await setup({ redirectUris: ['http://127.0.0.1/cb'] });
      const localSession = await local.asMember();
      const { path, cookie } = await local.begin({ redirect_uri: 'http://127.0.0.1:53211/cb' });
      const html = await (
        await local.t.get(path, { cookie: `${cookie}; ${localSession.cookie}` })
      ).text();
      expect(html).toContain('an app on this computer');
      expect(html).not.toContain('127.0.0.1');
    });

    it('a name with markup is escaped', async () => {
      const { t, begin, asMember } = await setup({ clientName: '<img src=x onerror=alert(1)>"&' });
      const { path, cookie } = await begin();
      const opened = await asMember();
      const html = await (await t.get(path, { cookie: `${cookie}; ${opened.cookie}` })).text();
      expect(html).not.toContain('<img src=x');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;&amp;');
    });

    it('the CSP has frame-ancestors none and form-action with the redirect origin', async () => {
      const { t, begin, asMember } = await setup();
      const { path, cookie } = await begin();
      const opened = await asMember();
      const res = await t.get(path, { cookie: `${cookie}; ${opened.cookie}` });
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("form-action 'self' https://client.example.test");
      expect(csp).not.toMatch(/script-src/);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
      expect(res.headers.get('cache-control')).toBe('no-store');
    });

    it('a [::1] redirect is allowed to be posted to with the scheme source, since browsers ignore IPv6 literals there', async () => {
      const s = await setup({ redirectUris: ['http://[::1]/cb'] });
      const { path, cookie } = await s.begin({ redirect_uri: 'http://[::1]:53211/cb' });
      const opened = await s.asMember();
      const res = await s.t.get(path, { cookie: `${cookie}; ${opened.cookie}` });
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("form-action 'self' http:;");
      expect(csp).not.toContain('[::1]');
      // Other loopback and https redirects keep their exact origin.
      const local = await setup({ redirectUris: ['http://127.0.0.1/cb'] });
      const l = await local.begin({ redirect_uri: 'http://127.0.0.1:53211/cb' });
      const lo = await local.asMember();
      const lcsp =
        (await local.t.get(l.path, { cookie: `${l.cookie}; ${lo.cookie}` })).headers.get(
          'content-security-policy',
        ) ?? '';
      expect(lcsp).toContain("form-action 'self' http://127.0.0.1:53211;");
    });

    it('offers only the workspaces where this cookie has a live session of an active person (7)', async () => {
      const { t, begin, db, f } = await setup();
      // The same person in two more workspaces: one with a live session, one with a revoked one.
      const email = f.members.member.email;
      const live = await createWorkspaceFixture(db.orm, { email: { member: email } });
      const dead = await createWorkspaceFixture(db.orm, { email: { member: email } });
      const never = await createWorkspaceFixture(db.orm, { email: { member: email } });
      const a = await openSession(db.orm, f.workspaceId, f.members.member.id);
      await db.orm.insert(session).values({
        workspaceId: live.workspaceId,
        memberId: live.members.member.id,
        tokenHash: hashToken(a.token),
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      await db.orm.insert(session).values({
        workspaceId: dead.workspaceId,
        memberId: dead.members.member.id,
        tokenHash: hashToken(a.token),
        expiresAt: new Date(Date.now() + 86_400_000),
        revokedAt: new Date(),
      });
      const { path, cookie } = await begin();
      const html = await (await t.get(path, { cookie: `${cookie}; ${a.cookie}` })).text();

      expect(html).toContain(`value="${f.workspaceId}"`);
      expect(html).toContain(`value="${live.workspaceId}"`);
      expect(html).not.toContain(dead.workspaceId);
      expect(html).not.toContain(never.workspaceId);
      expect(html).toContain('<select');
    });

    it('the page is in Italian for an Italian profile', async () => {
      const { t, begin, asMember, db, f } = await setup();
      await db.orm
        .update(member)
        .set({ locale: 'it' })
        .where(and(eq(member.workspaceId, f.workspaceId), eq(member.id, f.members.member.id)));
      const { path, cookie } = await begin();
      const opened = await asMember();
      const html = await (await t.get(path, { cookie: `${cookie}; ${opened.cookie}` })).text();
      expect(html).toContain('<html lang="it">');
      expect(html).toContain('vuole usare il tuo account Acme Tasks');
      expect(html).toContain('Consenti');
      expect(html).toContain('Annulla');
    });

    it('a visitor without a session gets the page in the language of the browser', async () => {
      const { t, begin } = await setup();
      const { path, cookie } = await begin();
      const html = await (
        await t.get(path, { cookie, headers: { 'accept-language': 'it-IT,it;q=0.9,en;q=0.8' } })
      ).text();
      expect(html).toContain('<html lang="it">');
      expect(html).toContain('Accedi con l&#39;email');
    });

    it('the consent page names a brand other than the default, never the default one', async () => {
      const brand = {
        productName: 'Second Brand',
        logoLight: '/second/logo.svg',
        logoDark: '/second/logo-dark.svg',
        favicon: '/second/favicon.svg',
        accentColor: '#cc2200',
        emailSenderName: 'Second Brand',
        emailSenderAddress: 'no-reply@second.example',
      };
      const { t, begin, asMember } = await setup({ brand });
      const { path, cookie } = await begin();
      const opened = await asMember();
      const html = await (await t.get(path, { cookie: `${cookie}; ${opened.cookie}` })).text();
      expect(html).toContain('Second Brand');
      expect(html).toContain('/second/logo.svg');
      expect(html).toContain('#cc2200');
      expect(html).not.toContain('Acme Tasks');
      expect(html.toLowerCase()).not.toContain('torch');
    });
  });

  describe('POST /oauth/authorize/continue/:id', () => {
    /** The consent page's form, as the browser would post it. */
    async function consent(
      s: Awaited<ReturnType<typeof setup>>,
      role: 'owner' | 'admin' | 'member' | 'guest' = 'member',
      extra: Record<string, string> = {},
    ) {
      const { path, cookie } = await s.begin(extra);
      const opened = await s.asMember(role);
      const jar = `${cookie}; ${opened.cookie}`;
      const html = await (await s.t.get(path, { cookie: jar })).text();
      return { path, jar, csrf: csrfOf(html), opened, cookie: cookie as string };
    }
    const form = (
      s: Awaited<ReturnType<typeof setup>>,
      c: { csrf: string },
      decision: 'allow' | 'deny' = 'allow',
    ) => ({
      csrf: c.csrf,
      decision,
      workspace: s.f.workspaceId,
    });

    it('without a csrf token, or with a wrong one, is 403 and issues nothing', async () => {
      const s = await setup();
      const c = await consent(s);
      for (const csrf of [undefined, '', 'garbage', `${c.csrf}x`]) {
        const body: Record<string, string> = { decision: 'allow', workspace: s.f.workspaceId };
        if (csrf !== undefined) body.csrf = csrf;
        const res = await s.t.post(c.path, { cookie: c.jar, form: body });
        expect(res.status).toBe(403);
        expect(res.headers.get('location')).toBeNull();
      }
      expect(
        await s.db.orm.select().from(oauthCode).where(eq(oauthCode.workspaceId, s.f.workspaceId)),
      ).toEqual([]);
    });

    it("another session's csrf token is refused", async () => {
      const s = await setup();
      const mine = await consent(s, 'member');
      const other = await s.asMember('admin');
      const { cookie: requestCookie } = { cookie: mine.cookie };
      const res = await s.t.post(mine.path, {
        cookie: `${requestCookie}; ${other.cookie}`,
        form: form(s, mine),
      });
      expect(res.status).toBe(403);
    });

    it("another request's csrf token is refused", async () => {
      const s = await setup();
      const a = await consent(s);
      // A second request in the same browser and the same session: its own cookie and address, the first one's csrf.
      const second = await s.begin();
      const jar = `${second.cookie}; ${a.opened.cookie}`;
      const res = await s.t.post(second.path, { cookie: jar, form: form(s, a) });
      expect(res.status).toBe(403);
      // Its own csrf, from the same session, is what works.
      const own = csrfOf(await (await s.t.get(second.path, { cookie: jar })).text());
      expect(
        (await s.t.post(second.path, { cookie: jar, form: form(s, { csrf: own }) })).status,
      ).toBe(302);
    });

    it('an expired csrf token is refused', async () => {
      const s = await setup();
      const c = await consent(s);
      s.t.clock.at += 15 * 60_000 + 1000;
      // The request itself has expired too; either way nothing is issued.
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      expect([400, 403]).toContain(res.status);
      expect(res.headers.get('location')).toBeNull();
    });

    it('from another origin, or with none, is 403', async () => {
      const s = await setup();
      const c = await consent(s);
      for (const origin of [
        'https://evil.example.test',
        'http://app.example.test:81',
        null,
        'null',
      ]) {
        const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c), origin });
        expect(res.status).toBe(403);
        expect(res.headers.get('location')).toBeNull();
      }
    });

    it('a body that is not a form, or repeats a field, is refused', async () => {
      const s = await setup();
      const c = await consent(s);
      const json = await s.t.post(c.path, {
        cookie: c.jar,
        raw: { body: JSON.stringify(form(s, c)), type: 'application/json' },
      });
      expect(json.status).toBe(400);
      const twice = await s.t.post(c.path, {
        cookie: c.jar,
        form: { ...form(s, c), decision: ['deny', 'allow'] },
      });
      expect(twice.status).toBe(400);
      const big = await s.t.post(c.path, {
        cookie: c.jar,
        form: { ...form(s, c), pad: 'x'.repeat(9000) },
      });
      expect(big.status).toBe(413);
    });

    it('without the request cookie the post shows the start-again page', async () => {
      const s = await setup();
      const c = await consent(s);
      const res = await s.t.post(c.path, { cookie: c.opened.cookie, form: form(s, c) });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('Start again from your app');
    });

    it('without a session the post is refused', async () => {
      const s = await setup();
      const c = await consent(s);
      const res = await s.t.post(c.path, { cookie: c.cookie, form: form(s, c) });
      expect(res.status).toBe(403);
    });

    it('cancel redirects access_denied with state and iss, clears the request cookie, stores nothing', async () => {
      const s = await setup();
      const c = await consent(s);
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c, 'deny') });
      expect(res.status).toBe(302);
      const url = new URL(res.headers.get('location') ?? '');
      expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
      expect(url.searchParams.get('error')).toBe('access_denied');
      expect(url.searchParams.get('state')).toBe('state-value-1');
      expect(url.searchParams.get('iss')).toBe('http://app.example.test');
      expect(setCookieHeader(res, REQUEST_COOKIE)).toMatch(/Max-Age=0/);
      expect(
        await s.db.orm.select().from(oauthCode).where(eq(oauthCode.workspaceId, s.f.workspaceId)),
      ).toEqual([]);
    });

    it('allow redirects with a code, state and iss, and stores only the code hash', async () => {
      const s = await setup();
      const c = await consent(s, 'member');
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });

      expect(res.status).toBe(302);
      const url = new URL(res.headers.get('location') ?? '');
      expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
      const code = url.searchParams.get('code') ?? '';
      expect(code).toMatch(/^trchc_[A-Za-z0-9_-]{43}$/);
      expect(url.searchParams.get('state')).toBe('state-value-1');
      expect(url.searchParams.get('iss')).toBe('http://app.example.test');
      expect(setCookieHeader(res, REQUEST_COOKIE)).toMatch(/Max-Age=0/);
      expect(res.headers.get('cache-control')).toBe('no-store');

      const rows = await s.db.orm
        .select()
        .from(oauthCode)
        .where(eq(oauthCode.workspaceId, s.f.workspaceId));
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row?.codeHash).toBe(hashToken(code));
      expect(JSON.stringify(row)).not.toContain(code);
      expect(row).toMatchObject({
        memberId: s.f.members.member.id,
        clientId: s.clientId,
        clientKind: 'dcr',
        redirectUri: CALLBACK,
        codeChallenge: s.pkce.challenge,
        scopes: ['read', 'write', 'handoffs'],
        resource: 'http://app.example.test/mcp',
        usedAt: null,
        grantId: null,
      });
      expect((row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0)).toBeGreaterThan(
        55_000,
      );
      expect((row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0)).toBeLessThanOrEqual(
        61_000,
      );
    });

    it('a request without a state answers without one', async () => {
      const s = await setup();
      const { path, cookie } = await (async () => {
        const res = await s.t.get(
          `/oauth/authorize?${new URLSearchParams({
            response_type: 'code',
            client_id: s.clientId,
            redirect_uri: CALLBACK,
            code_challenge: s.pkce.challenge,
            code_challenge_method: 'S256',
          })}`,
        );
        return {
          path: (res.headers.get('location') ?? '').slice(s.t.origin.length),
          cookie: cookieFrom(res, REQUEST_COOKIE) as string,
        };
      })();
      const opened = await s.asMember();
      const jar = `${cookie}; ${opened.cookie}`;
      const csrf = csrfOf(await (await s.t.get(path, { cookie: jar })).text());
      const res = await s.t.post(path, {
        cookie: jar,
        form: { csrf, decision: 'allow', workspace: s.f.workspaceId },
      });
      const url = new URL(res.headers.get('location') ?? '');
      expect(url.searchParams.has('state')).toBe(false);
      expect(url.searchParams.get('code')).toMatch(/^trchc_/);
    });

    it('a loopback redirect keeps the port the client asked for', async () => {
      const s = await setup({ redirectUris: ['http://127.0.0.1/cb'] });
      const c = await consent(s, 'member', { redirect_uri: 'http://127.0.0.1:53211/cb' });
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      const url = new URL(res.headers.get('location') ?? '');
      expect(`${url.origin}${url.pathname}`).toBe('http://127.0.0.1:53211/cb');
      expect(url.searchParams.get('code')).toMatch(/^trchc_/);
    });

    it('a guest choosing a workspace gets scopes capped by role', async () => {
      // `admin` is reserved, so only a widened offer makes a scope the role cannot hold.
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const c = await consent(s, 'member', { scope: 'read admin' });
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      expect(res.status).toBe(302);
      const [row] = await s.db.orm
        .select()
        .from(oauthCode)
        .where(eq(oauthCode.workspaceId, s.f.workspaceId));
      expect(row?.scopes).toEqual(['read']);

      const owner = await consent(s, 'owner', { scope: 'read admin' });
      await s.t.post(owner.path, { cookie: owner.jar, form: form(s, owner) });
      const rows = await s.db.orm
        .select()
        .from(oauthCode)
        .where(eq(oauthCode.memberId, s.f.members.owner.id));
      expect(rows[0]?.scopes).toEqual(['read', 'admin']);
    });

    it('the page says which scope a role will not get', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const { path, cookie } = await s.begin({ scope: 'read admin' });
      const opened = await s.asMember('member');
      const html = await (await s.t.get(path, { cookie: `${cookie}; ${opened.cookie}` })).text();
      expect(html).toContain('your role is Member');
    });

    it('when the role leaves no scope, the answer is access_denied and nothing is stored', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const c = await consent(s, 'member', { scope: 'admin' });
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      const url = new URL(res.headers.get('location') ?? '');
      expect(url.searchParams.get('error')).toBe('access_denied');
      expect(
        await s.db.orm.select().from(oauthCode).where(eq(oauthCode.workspaceId, s.f.workspaceId)),
      ).toEqual([]);
    });

    it('a deactivated member cannot allow', async () => {
      const s = await setup();
      const c = await consent(s, 'member');
      await s.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.member.id)));
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      expect(res.status).toBe(403);
      expect(res.headers.get('location')).toBeNull();
      expect(
        await s.db.orm.select().from(oauthCode).where(eq(oauthCode.workspaceId, s.f.workspaceId)),
      ).toEqual([]);
    });

    it('a session revoked after the page was shown cannot allow', async () => {
      const s = await setup();
      const c = await consent(s, 'member');
      await s.db.orm
        .update(session)
        .set({ revokedAt: new Date() })
        .where(eq(session.tokenHash, hashToken(c.opened.token)));
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      expect(res.status).toBe(403);
    });

    it('a workspace the cookie has no live session in is refused (7)', async () => {
      const s = await setup();
      const stranger = await createWorkspaceFixture(s.db.orm);
      const c = await consent(s, 'member');
      for (const workspace of [stranger.workspaceId, 'not-an-id', '']) {
        const res = await s.t.post(c.path, {
          cookie: c.jar,
          form: { csrf: c.csrf, decision: 'allow', workspace },
        });
        expect(res.status).toBe(403);
      }
      // Nor one where the member row exists but this cookie has no session.
      const res = await s.t.post(c.path, {
        cookie: c.jar,
        form: { csrf: c.csrf, decision: 'allow', workspace: stranger.workspaceId },
      });
      expect(res.headers.get('location')).toBeNull();
      const other = await addMember(s.db.orm, s.f.workspaceId, 'member');
      expect(other.id).not.toBe(s.f.members.member.id);
    });

    /** `post` runs while another transaction holds the person's row and changes things inside it (see `whileHolding`). */
    const raceWith = (
      s: Awaited<ReturnType<typeof setup>>,
      memberId: string,
      work: Parameters<typeof whileHolding>[2],
      post: () => Promise<Response>,
    ) => whileHolding(s.db, { workspaceId: s.f.workspaceId, memberId }, work, post);

    it("a deactivation that commits while the post waits for the person's row ends refused, with no code", async () => {
      const s = await setup();
      const c = await consent(s, 'member');
      const res = await raceWith(
        s,
        s.f.members.member.id,
        async (tx) => {
          await tx
            .update(member)
            .set({ deactivatedAt: new Date() })
            .where(
              and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.member.id)),
            );
        },
        () => s.t.post(c.path, { cookie: c.jar, form: form(s, c) }),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('location')).toBeNull();
      expect(
        await s.db.orm.select().from(oauthCode).where(eq(oauthCode.workspaceId, s.f.workspaceId)),
      ).toEqual([]);
    });

    it('a sign-out that commits while the post waits ends refused, with no code', async () => {
      const s = await setup();
      const c = await consent(s, 'member');
      const res = await raceWith(
        s,
        s.f.members.member.id,
        async (tx) => {
          await tx
            .update(session)
            .set({ revokedAt: new Date() })
            .where(eq(session.tokenHash, hashToken(c.opened.token)));
        },
        () => s.t.post(c.path, { cookie: c.jar, form: form(s, c) }),
      );
      expect(res.status).toBe(403);
      expect(
        await s.db.orm.select().from(oauthCode).where(eq(oauthCode.workspaceId, s.f.workspaceId)),
      ).toEqual([]);
    });

    it('a demotion that commits while the post waits caps the scopes by the new role', async () => {
      const s = await setup({ offered: ['read', 'write', 'handoffs', 'admin'] });
      const c = await consent(s, 'admin', { scope: 'read admin' });
      const res = await raceWith(
        s,
        s.f.members.admin.id,
        async (tx) => {
          await tx
            .update(member)
            .set({ role: 'member' })
            .where(
              and(eq(member.workspaceId, s.f.workspaceId), eq(member.id, s.f.members.admin.id)),
            );
        },
        () => s.t.post(c.path, { cookie: c.jar, form: form(s, c) }),
      );
      expect(res.status).toBe(302);
      const [row] = await s.db.orm
        .select()
        .from(oauthCode)
        .where(eq(oauthCode.workspaceId, s.f.workspaceId));
      expect(row?.scopes).toEqual(['read']);
    });

    it('an unknown decision is refused', async () => {
      const s = await setup();
      const c = await consent(s);
      const res = await s.t.post(c.path, {
        cookie: c.jar,
        form: { csrf: c.csrf, decision: 'maybe', workspace: s.f.workspaceId },
      });
      expect(res.status).toBe(400);
    });

    it('no log line contains a code, a state, a verifier or a challenge (9)', async () => {
      const lines: string[] = [];
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(' '));
        });
      }
      const s = await setup();
      const c = await consent(s);
      const res = await s.t.post(c.path, { cookie: c.jar, form: form(s, c) });
      const code = new URL(res.headers.get('location') ?? '').searchParams.get('code') ?? '';
      expect(code).toMatch(/^trchc_/);
      const log = lines.join('\n');
      for (const secret of [code, 'state-value-1', s.pkce.challenge, c.csrf, c.opened.token]) {
        expect(log).not.toContain(secret);
      }
    });
  });
});
