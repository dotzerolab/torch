// Which redirect addresses a connecting client may register, and when a presented one matches a registered one
// (RFC 8252 section 7.3 for the loopback case). Pure: the server and the tests share it.

/** The longest redirect address accepted; the sealed client id and the stored grants must fit around it. */
export const MAX_REDIRECT_URI_LENGTH = 2048;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
// Anything the URL parser would silently drop or rewrite (tabs, newlines, backslashes, spaces) is refused up front, so
// the string we compare and later redirect to is the string that was checked.
const FORBIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\s\\]/u;
const SCHEME_AND_AUTHORITY = /^https?:\/\/([^/?#]*)/i;

/**
 * `https:` with a host, or `http:` on `127.0.0.1`, `[::1]` or `localhost`; no fragment, no username or password; at most
 * 2048 characters. Custom schemes are refused.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > MAX_REDIRECT_URI_LENGTH) {
    return false;
  }
  if (FORBIDDEN_CHARACTERS.test(uri) || uri.includes('#')) return false;
  const authority = SCHEME_AND_AUTHORITY.exec(uri)?.[1];
  if (authority === undefined || authority.includes('@')) return false;

  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '' || url.hostname === '') {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

const LOOPBACK_URI =
  /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?(\/[^?#]*)?(\?[^#]*)?$/;

/**
 * Exact string equality, except that two `http:` addresses on the same loopback host (`127.0.0.1`, `[::1]` or
 * `localhost`) match whatever their ports are: native clients pick a free port at run time and often register the
 * address without one. Scheme, host, path and query stay compared as written (`localhost` never matches `127.0.0.1`),
 * and `https:` addresses never get the port exception. An address that is not itself allowed never matches.
 */
export function redirectMatches(registered: string, presented: string): boolean {
  if (!isAllowedRedirectUri(registered) || !isAllowedRedirectUri(presented)) return false;
  if (registered === presented) return true;
  const a = LOOPBACK_URI.exec(registered);
  const b = LOOPBACK_URI.exec(presented);
  if (!a || !b) return false;
  return a[1] === b[1] && (a[2] ?? '') === (b[2] ?? '') && (a[3] ?? '') === (b[3] ?? '');
}

/**
 * Where sign-in may send a browser back to: the continuation of one authorization request, nothing else. The server
 * checks it when it issues the sign-in link and the web page checks it again before it navigates, so no address that
 * reaches this pattern can leave the site (no scheme, no host, no dot segment, no query).
 */
export const CONTINUE_PATH = /^\/oauth\/authorize\/continue\/[A-Za-z0-9_-]{20,200}$/;
