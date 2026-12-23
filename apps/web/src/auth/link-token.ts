import { CONTINUE_PATH } from '@torch/shared/oauth-redirect';

// The sign-in token rides in the URL fragment (`/auth/verify#token=...`): a browser never sends a fragment to a
// server, so the token stays out of access logs, proxy logs and the Referer header.

// Shape only, loose on purpose (the server owns the real format): enough to never send anything odd along.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

/** The token in a `location.hash` value, or null when there is none or it cannot be one. A query string never counts. */
export function readLinkToken(hash: string): string | null {
  if (!hash.startsWith('#')) return null;
  const value = new URLSearchParams(hash.slice(1)).get('token');
  return value !== null && TOKEN_SHAPE.test(value) ? value : null;
}

/**
 * The way back a sign-in link may carry (`#token=...&next=...`): the continuation of one authorization request and
 * nothing else. The server only puts such an address in a link; this checks again, because the page is what navigates.
 */
export function readLinkNext(hash: string): string | null {
  if (!hash.startsWith('#')) return null;
  const value = new URLSearchParams(hash.slice(1)).get('next');
  return value !== null && CONTINUE_PATH.test(value) ? value : null;
}

/** The same for the query of the sign-in page (`/login?next=...`), where the consent page sends a signed-out person. */
export function readLoginNext(search: string): string | null {
  const value = new URLSearchParams(search).get('next');
  return value !== null && CONTINUE_PATH.test(value) ? value : null;
}
