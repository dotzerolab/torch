// Who is calling the token and revocation endpoints: the client, by the credentials it presents (RFC 6749 section 2.3).
//
//   - `client_secret_basic`: `Authorization: Basic base64(urlencode(client_id) ":" urlencode(client_secret))`;
//   - `client_secret_post`: `client_id` and `client_secret` in the form body;
//   - a public client (`none`): `client_id` only, and no secret at all.
//
// A request that presents credentials in both places is `invalid_request`. A public client is verified with
// `presented = undefined`, never an empty string, so "no secret" and "an empty secret" are different things: the
// second is refused for a public client.
import type { ResolvedClient } from './clients.ts';
import { verifyClientSecret } from './clients.ts';

export type ClientAuthDeps = {
  resolveClient(clientId: string): Promise<ResolvedClient | null>;
  key: Uint8Array | null;
};

export type ClientAuthResult =
  | { ok: true; client: ResolvedClient }
  | {
      ok: false;
      status: 400 | 401;
      error: 'invalid_request' | 'invalid_client';
      description: string;
    };

const MAX_BASIC_LENGTH = 4096;

const refused = (
  status: 400 | 401,
  error: 'invalid_request' | 'invalid_client',
  description: string,
): ClientAuthResult => ({ ok: false, status, error, description });

/** `application/x-www-form-urlencoded` decoding of one Basic credential: `+` is a space, `%XX` is a byte. */
function formDecode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/** The id and secret of a Basic header, null when there is none, or 'malformed'. */
function readBasic(
  header: string | undefined,
): { id: string; secret: string } | null | 'malformed' {
  if (header === undefined) return null;
  const match = /^Basic(?: +(\S*))?$/i.exec(header.trim());
  if (!match) return null; // another scheme: not ours to read
  const encoded = match[1];
  if (!encoded || encoded.length > MAX_BASIC_LENGTH || !/^[A-Za-z0-9+/]+=*$/.test(encoded)) {
    return 'malformed';
  }
  const text = Buffer.from(encoded, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  if (colon === -1) return 'malformed';
  const id = formDecode(text.slice(0, colon));
  const secret = formDecode(text.slice(colon + 1));
  if (id === null || secret === null || id === '') return 'malformed';
  return { id, secret };
}

export async function authenticateClient(
  authorization: string | undefined,
  form: URLSearchParams,
  deps: ClientAuthDeps,
): Promise<ClientAuthResult> {
  const basic = readBasic(authorization);
  if (basic === 'malformed')
    return refused(401, 'invalid_client', 'The Authorization header is not valid.');

  const bodyId = form.get('client_id');
  const bodySecret = form.get('client_secret');
  let clientId: string;
  let presented: string | undefined;

  if (basic) {
    // Credentials in both places is a mistake, or an attempt to be read two ways: refuse it.
    if (bodySecret !== null || (bodyId !== null && bodyId !== basic.id)) {
      return refused(400, 'invalid_request', 'Present the client credentials in one place only.');
    }
    clientId = basic.id;
    presented = basic.secret;
  } else {
    if (bodyId === null || bodyId === '') {
      return refused(400, 'invalid_request', 'client_id is required.');
    }
    clientId = bodyId;
    presented = bodySecret ?? undefined;
  }

  const client = await deps.resolveClient(clientId);
  if (!client || !verifyClientSecret(client, presented, deps.key)) {
    return refused(401, 'invalid_client', 'Client authentication failed.');
  }
  return { ok: true, client };
}
