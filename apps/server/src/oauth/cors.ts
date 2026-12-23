// CORS of the endpoints a web page of another origin may call: registration, token and revocation. Only the origins the
// operator listed in MCP_ALLOWED_ORIGINS (the same list that gates `/mcp`) get a header, and then only for POST and its
// preflight, never with credentials: these endpoints take no cookie, so a browser has nothing of the person's to send.
// An origin that is not listed gets no header at all, which is how a browser knows to refuse the answer. The endpoints
// a person's browser navigates to (`/oauth/authorize*`) never get any: nothing there is meant for a script.
import type { MiddlewareHandler } from 'hono';

const ALLOWED_METHODS = 'POST, OPTIONS';
const ALLOWED_HEADERS = 'Content-Type, Authorization';
const PREFLIGHT_MAX_AGE_SECONDS = '600';

export function oauthCors(allowedOrigins: readonly string[]): MiddlewareHandler {
  const listed = new Set(allowedOrigins);
  return async (c, next) => {
    const origin = c.req.header('origin');
    const allowed = origin !== undefined && listed.has(origin);

    if (c.req.method === 'OPTIONS' && allowed) {
      return c.body(null, 204, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': ALLOWED_METHODS,
        'Access-Control-Allow-Headers': ALLOWED_HEADERS,
        'Access-Control-Max-Age': PREFLIGHT_MAX_AGE_SECONDS,
        Vary: 'Origin',
      });
    }
    await next();
    // The answer depends on the Origin header whether or not it was listed.
    c.res.headers.append('Vary', 'Origin');
    if (allowed) c.res.headers.set('Access-Control-Allow-Origin', origin);
  };
}
