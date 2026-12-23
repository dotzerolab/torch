// The browser half of the authorization flow:
//   GET  /oauth/authorize                  a client sends the person here; the request is checked and kept in a sealed cookie
//   GET  /oauth/authorize/continue/:id     sign in if needed, then the consent page
//   POST /oauth/authorize/continue/:id     Allow or Cancel
//
// Nothing about a request is stored on the server until the person allows it: the request lives in a cookie that the
// server signed (seal.ts, purpose `authreq`), so abandoned requests cost nothing and cannot be listed. The cookie is
// not what lets anything happen: the person's session and a CSRF token tied to both the session and the request must
// agree on the POST, and the code is made only inside a transaction that locks the person's row and looks again at
// whether they are still active, still signed in, and what their role is.
//
// Nothing here logs: not a query string, a code, a state, a verifier or a token.
import { createHash } from 'node:crypto';
import type { Brand } from '@torch/shared/brand';
import { member, oauthCode, session, workspace } from '@torch/shared/db/schema';
import { detectLocale, type Locale } from '@torch/shared/i18n';
import { allowedScopes, type McpScope, OFFERED_SCOPES } from '@torch/shared/mcp-scopes';
import { CONTINUE_PATH } from '@torch/shared/oauth-redirect';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { generateCookie } from 'hono/cookie';
import { clientIp, clientKey, createRateLimiter } from '../auth/rate-limit.ts';
import { isSecureUrl, readSessionToken } from '../auth/sessions.ts';
import { hashToken } from '../auth/tokens.ts';
import type { Orm } from '../db.ts';
import { generateSecret } from '../tokens/format.ts';
import { type AuthRequest, errorRedirect, parseAuthorizeQuery } from './authorize-request.ts';
import type { ResolvedClient } from './clients.ts';
import {
  type ConsentWorkspace,
  type ErrorPage,
  isLoopbackAddress,
  renderBackPage,
  renderConsentPage,
  renderErrorPage,
  renderSignInPage,
} from './consent.ts';
import { seal, unseal } from './seal.ts';
import type { OAuthUrls } from './urls.ts';

export type AuthorizeDeps = {
  orm: Orm;
  /** OAUTH_SIGNING_KEY: the routes are only mounted when there is one. */
  key: Uint8Array;
  urls: OAuthUrls;
  appUrl: string;
  brand: Brand;
  trustProxy: boolean;
  now: () => Date;
  resolveClient(clientId: string): Promise<ResolvedClient | null>;
  offered?: readonly McpScope[];
};

const REQUEST_TTL_MS = 15 * 60_000;
const CODE_TTL_MS = 60_000;
const AUTHORIZE_PER_MINUTE = 30;
const MINUTE_MS = 60_000;
const MAX_FORM_BYTES = 8 * 1024;
/**
 * The most characters of the sealed request in its cookie. Browsers keep about 4096 bytes per cookie (name, value and
 * attributes together): a request that would not fit is refused up front, never sent in a cookie that gets dropped.
 */
export const MAX_REQUEST_COOKIE_LENGTH = 3800;
const CONTINUE_PREFIX = '/oauth/authorize/continue/';
const SOURCE = /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/;

const localeOf = (c: Context): Locale =>
  detectLocale(
    (c.req.header('accept-language') ?? '').split(',')[0]?.split(';')[0]?.trim() || undefined,
  );

/** The value of one cookie of the request, or undefined. */
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator !== -1 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return undefined;
}

function isAuthRequest(value: unknown): value is AuthRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.clientId === 'string' &&
    (v.clientKind === 'cimd' || v.clientKind === 'dcr') &&
    typeof v.clientName === 'string' &&
    typeof v.redirectUri === 'string' &&
    (v.state === null || typeof v.state === 'string') &&
    typeof v.codeChallenge === 'string' &&
    Array.isArray(v.scopes) &&
    v.scopes.every((scope) => typeof scope === 'string') &&
    typeof v.resource === 'string'
  );
}

/** What binds the consent form to this browser's session: a hash that is not the one the database stores. */
const sessionBinding = (sessionToken: string) =>
  createHash('sha256').update(`oauth-csrf.${sessionToken}`).digest('base64url');

type SessionRow = ConsentWorkspace & { memberId: string; email: string; locale: Locale };

export function createAuthorizeRoutes(deps: AuthorizeDeps): Hono {
  const { urls, key } = deps;
  const offered = deps.offered ?? OFFERED_SCOPES;
  const requestCookie = isSecureUrl(deps.appUrl) ? '__Host-oauth_req' : 'oauth_req';
  const limiter = createRateLimiter({
    limit: AUTHORIZE_PER_MINUTE,
    windowMs: MINUTE_MS,
    now: () => deps.now().getTime(),
  });
  const app = new Hono();

  // --- responses: every one of them carries the same headers ---------------------------------------------------

  function pageHeaders(c: Context, formOrigin?: string) {
    // Browsers do not match an IPv6 literal in a source list: for an app on `[::1]` the scheme source is what lets the
    // redirect after Allow or Cancel through (it stays local: that is all `http:` is accepted for here).
    const formAction = formOrigin?.startsWith('http://[')
      ? ' http:'
      : formOrigin && SOURCE.test(formOrigin)
        ? ` ${formOrigin}`
        : '';
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    );
    c.header('X-Frame-Options', 'DENY');
    // Not `no-referrer`: with it a browser posts the consent form with `Origin: null`, which the POST refuses. `same-origin`
    // sends the real origin to this site and nothing to any other.
    c.header('Referrer-Policy', 'same-origin');
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
  }
  function html(
    c: Context,
    status: 200 | 400 | 403 | 413 | 429,
    body: string,
    formOrigin?: string,
  ) {
    pageHeaders(c, formOrigin);
    c.header('Content-Type', 'text/html; charset=utf-8');
    return c.body(body, status);
  }
  function errorPage(c: Context, status: 400 | 403 | 413 | 429, kind: ErrorPage, locale?: Locale) {
    return html(
      c,
      status,
      renderErrorPage({ brand: deps.brand, locale: locale ?? localeOf(c), kind }),
    );
  }
  function redirect(c: Context, location: string) {
    pageHeaders(c);
    c.header('Location', location);
    return c.body(null, 302);
  }
  const clearRequestCookie = (c: Context) =>
    c.header(
      'Set-Cookie',
      generateCookie(requestCookie, '', {
        httpOnly: true,
        secure: isSecureUrl(deps.appUrl),
        sameSite: 'Lax',
        path: '/',
        maxAge: 0,
      }),
      { append: true },
    );

  // --- the request in its cookie -------------------------------------------------------------------------------

  /** The request this browser started and that this address names, or null: absent, changed, expired, or another one. */
  function readRequest(c: Context, id: string): AuthRequest | null {
    if (!CONTINUE_PATH.test(`${CONTINUE_PREFIX}${id}`)) return null;
    const cookie = readCookie(c.req.raw, requestCookie);
    if (!cookie) return null;
    const payload = unseal<unknown>(key, 'authreq', cookie, deps.now());
    return isAuthRequest(payload) && payload.id === id ? payload : null;
  }

  // --- who is signed in ----------------------------------------------------------------------------------------

  /**
   * The workspaces where this browser has a live session of an active person, oldest workspace first. Anything else
   * (a revoked or expired session, a deactivated member, a service account, a session of another browser) is absent.
   */
  async function liveSession(
    c: Context,
  ): Promise<{ token: string; workspaces: SessionRow[] } | null> {
    const token = readSessionToken(c.req.raw, deps.appUrl);
    if (!token) return null;
    const rows = await deps.orm
      .select({
        id: workspace.id,
        name: workspace.name,
        memberId: member.id,
        role: member.role,
        email: member.email,
        locale: member.locale,
      })
      .from(session)
      .innerJoin(
        member,
        and(eq(member.workspaceId, session.workspaceId), eq(member.id, session.memberId)),
      )
      .innerJoin(workspace, eq(workspace.id, session.workspaceId))
      .where(
        and(
          eq(session.tokenHash, hashToken(token)),
          isNull(session.revokedAt),
          gt(session.expiresAt, deps.now()),
          eq(member.kind, 'person'),
          isNull(member.deactivatedAt),
        ),
      )
      .orderBy(asc(workspace.createdAt), asc(workspace.id));
    return rows.length === 0 ? null : { token, workspaces: rows };
  }

  // --- GET /authorize ------------------------------------------------------------------------------------------

  app.get('/authorize', async (c) => {
    // First of all, before anything is resolved: resolving an https client_id is an outbound request.
    const limited = limiter.hit(clientKey(clientIp(c.req.raw, c.env, deps.trustProxy)));
    if (!limited.allowed) {
      c.header('Retry-After', String(limited.retryAfterSeconds));
      return errorPage(c, 429, 'rate_limited');
    }

    const parsed = await parseAuthorizeQuery(new URL(c.req.url).searchParams, {
      resolveClient: deps.resolveClient,
      urls,
      offered,
    });
    if (!parsed.ok) {
      if ('redirect' in parsed) {
        // The person has not acted yet. An app on this computer gets its error at once; anything else is shown with a
        // link, so that registering an address (open to anybody) never lets a link on this site send a visitor there.
        if (isLoopbackAddress(parsed.redirect)) return redirect(c, parsed.redirect);
        return html(
          c,
          400,
          renderBackPage({
            brand: deps.brand,
            locale: localeOf(c),
            host: new URL(parsed.redirect).host,
            href: parsed.redirect,
          }),
        );
      }
      return errorPage(c, 400, parsed.page);
    }

    const sealed = seal(
      key,
      'authreq',
      parsed.request,
      new Date(deps.now().getTime() + REQUEST_TTL_MS),
    );
    if (sealed.length > MAX_REQUEST_COOKIE_LENGTH) return errorPage(c, 400, 'too_large');

    c.header(
      'Set-Cookie',
      generateCookie(requestCookie, sealed, {
        httpOnly: true,
        secure: isSecureUrl(deps.appUrl),
        sameSite: 'Lax',
        path: '/',
        maxAge: REQUEST_TTL_MS / 1000,
      }),
      { append: true },
    );
    return redirect(c, urls.continueAuthorize(parsed.request.id));
  });

  // --- GET /authorize/continue/:id -----------------------------------------------------------------------------

  app.get('/authorize/continue/:id', async (c) => {
    const id = c.req.param('id');
    const request = readRequest(c, id);
    if (!request) return errorPage(c, 400, 'expired');

    const signedIn = await liveSession(c);
    if (!signedIn) {
      return html(
        c,
        200,
        renderSignInPage({
          brand: deps.brand,
          locale: localeOf(c),
          clientName: request.clientName,
          loginPath: `/login?next=${encodeURIComponent(`${CONTINUE_PREFIX}${id}`)}`,
        }),
      );
    }

    const first = signedIn.workspaces[0] as SessionRow;
    const csrf = seal(
      key,
      'csrf',
      { requestId: id, sessionHash: sessionBinding(signedIn.token) },
      new Date(deps.now().getTime() + REQUEST_TTL_MS),
    );
    const allowedFor = (role: ConsentWorkspace['role']) => new Set(allowedScopes(role, offered));
    return html(
      c,
      200,
      renderConsentPage({
        brand: deps.brand,
        locale: first.locale,
        request,
        action: `${CONTINUE_PREFIX}${id}`,
        workspaces: signedIn.workspaces.map(({ id: workspaceId, name, role }) => ({
          id: workspaceId,
          name,
          role,
        })),
        email: first.email,
        csrf,
        cappedScopes: (ws) => request.scopes.filter((scope) => !allowedFor(ws.role).has(scope)),
      }),
      new URL(request.redirectUri).origin,
    );
  });

  // --- POST /authorize/continue/:id ----------------------------------------------------------------------------

  app.post(
    '/authorize/continue/:id',
    bodyLimit({
      maxSize: MAX_FORM_BYTES,
      onError: (c) => errorPage(c, 413, 'bad_request'),
    }),
    async (c) => {
      const id = c.req.param('id');
      // 1. Where the post comes from: exactly this instance's own origin. A page on another site cannot send it.
      if (c.req.header('origin') !== urls.issuer) return errorPage(c, 403, 'bad_request');

      // 2. A urlencoded form, each field once.
      const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
      if (type !== 'application/x-www-form-urlencoded') return errorPage(c, 400, 'bad_request');
      const form = new URLSearchParams(await c.req.text());
      const names = [...form.keys()];
      if (new Set(names).size !== names.length) return errorPage(c, 400, 'bad_request');

      // 3. The request this browser started, and the session it is signed in with.
      const request = readRequest(c, id);
      if (!request) return errorPage(c, 400, 'expired');
      const signedIn = await liveSession(c);
      if (!signedIn) return errorPage(c, 403, 'bad_request');

      // 4. The CSRF token: made for this request and this session, still fresh.
      const csrf = unseal<{ requestId?: unknown; sessionHash?: unknown }>(
        key,
        'csrf',
        form.get('csrf') ?? '',
        deps.now(),
      );
      if (!csrf || csrf.requestId !== id || csrf.sessionHash !== sessionBinding(signedIn.token)) {
        return errorPage(c, 403, 'bad_request');
      }

      const decision = form.get('decision');
      if (decision !== 'allow' && decision !== 'deny') return errorPage(c, 400, 'bad_request');

      clearRequestCookie(c);
      if (decision === 'deny') {
        return redirect(
          c,
          errorRedirect(request.redirectUri, urls, 'access_denied', request.state),
        );
      }

      // 5. The workspace: one where this very browser has a live session (what the page offered, checked again).
      const chosen = signedIn.workspaces.find((row) => row.id === form.get('workspace'));
      if (!chosen) return errorPage(c, 403, 'bad_request');

      const outcome = await deps.orm.transaction(async (tx) => {
        // The person's row first, as every writer of their credentials does: a deactivation running now either
        // finished (and is seen below) or waits for this transaction and then revokes what it finds.
        const [current] = await tx
          .select({ role: member.role, kind: member.kind, deactivatedAt: member.deactivatedAt })
          .from(member)
          .where(and(eq(member.workspaceId, chosen.id), eq(member.id, chosen.memberId)))
          .for('no key update');
        if (current?.kind !== 'person' || current.deactivatedAt !== null) {
          return { kind: 'refused' as const };
        }
        // A sign-out in another tab ends the session; an allow that began before it must not complete.
        const [live] = await tx
          .select({ id: session.id })
          .from(session)
          .where(
            and(
              eq(session.tokenHash, hashToken(signedIn.token)),
              eq(session.workspaceId, chosen.id),
              eq(session.memberId, chosen.memberId),
              isNull(session.revokedAt),
              gt(session.expiresAt, deps.now()),
            ),
          )
          .limit(1);
        if (!live) return { kind: 'refused' as const };

        // What the person's role allows right now; what is left of the request, or nothing.
        const allowed = new Set(allowedScopes(current.role, offered));
        const scopes = request.scopes.filter((scope) => allowed.has(scope));
        if (scopes.length === 0) return { kind: 'denied' as const };

        const made = generateSecret('code');
        await tx.insert(oauthCode).values({
          codeHash: made.hash,
          workspaceId: chosen.id,
          memberId: chosen.memberId,
          clientId: request.clientId,
          clientKind: request.clientKind,
          clientName: request.clientName,
          redirectUri: request.redirectUri,
          codeChallenge: request.codeChallenge,
          scopes,
          resource: request.resource,
          expiresAt: new Date(deps.now().getTime() + CODE_TTL_MS),
        });
        return { kind: 'issued' as const, code: made.secret };
      });

      if (outcome.kind === 'refused') return errorPage(c, 403, 'bad_request');
      if (outcome.kind === 'denied') {
        return redirect(
          c,
          errorRedirect(request.redirectUri, urls, 'access_denied', request.state),
        );
      }
      const back = new URL(request.redirectUri);
      back.searchParams.set('code', outcome.code);
      if (request.state !== null) back.searchParams.set('state', request.state);
      back.searchParams.set('iss', urls.issuer);
      return redirect(c, back.toString());
    },
  );

  return app;
}
