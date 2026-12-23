import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { parseAuthorizeQuery } from './authorize-request.ts';
import type { ResolvedClient } from './clients.ts';
import { oauthUrls } from './urls.ts';

const urls = oauthUrls('https://app.example.test');
const CHALLENGE = Buffer.from(randomBytes(32)).toString('base64url'); // 43 characters

const CLIENT: ResolvedClient = {
  clientId: 'https://client.example.test/metadata.json',
  kind: 'cimd',
  name: 'Example client',
  redirectUris: ['https://client.example.test/callback', 'http://127.0.0.1/cb'],
  authMethod: 'none',
};

function setup(client: ResolvedClient | null = CLIENT) {
  const resolveClient = vi.fn(async () => client);
  const parse = (params: Record<string, string | string[]>) => {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      for (const item of Array.isArray(value) ? value : [value]) query.append(name, item);
    }
    return parseAuthorizeQuery(query, { resolveClient, urls });
  };
  return { parse, resolveClient };
}

const valid = {
  response_type: 'code',
  client_id: CLIENT.clientId,
  redirect_uri: 'https://client.example.test/callback',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  state: 'xyz',
};

/** The redirect an error answers with, as URL parts. */
async function redirectOf(answer: Awaited<ReturnType<ReturnType<typeof setup>['parse']>>) {
  if (!('redirect' in answer))
    throw new Error(`expected a redirect, got ${JSON.stringify(answer)}`);
  const url = new URL(answer.redirect);
  return { url, params: url.searchParams };
}

describe('parseAuthorizeQuery', () => {
  it('a valid request becomes an AuthRequest with the offered scopes and a random id', async () => {
    const { parse } = setup();
    const answer = await parse(valid);
    expect(answer.ok).toBe(true);
    if (!answer.ok || !('request' in answer)) throw new Error('not ok');
    expect(answer.request).toMatchObject({
      clientId: CLIENT.clientId,
      clientKind: 'cimd',
      clientName: 'Example client',
      redirectUri: valid.redirect_uri,
      state: 'xyz',
      codeChallenge: CHALLENGE,
      scopes: ['read', 'write', 'handoffs'],
      resource: 'https://app.example.test/mcp',
    });
    expect(answer.request.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const second = await parse(valid);
    if (!second.ok || !('request' in second)) throw new Error('not ok');
    expect(second.request.id).not.toBe(answer.request.id);
  });

  it('an unknown client never redirects', async () => {
    const { parse } = setup(null);
    expect(await parse(valid)).toEqual({ ok: false, page: 'invalid_client' });
  });

  it('a missing, empty or repeated client_id never redirects', async () => {
    const { parse, resolveClient } = setup();
    const { client_id: _omitted, ...without } = valid;
    expect(await parse(without)).toEqual({ ok: false, page: 'invalid_client' });
    expect(await parse({ ...valid, client_id: '' })).toEqual({ ok: false, page: 'invalid_client' });
    expect(await parse({ ...valid, client_id: [CLIENT.clientId, CLIENT.clientId] })).toEqual({
      ok: false,
      page: 'invalid_client',
    });
    // An id that is missing, empty or repeated is never resolved: no outbound request for it.
    expect(resolveClient).not.toHaveBeenCalled();
  });

  it('a redirect not registered never redirects', async () => {
    const { parse } = setup();
    for (const redirect_uri of [
      'https://evil.example.test/callback',
      'https://client.example.test/callback/',
      'https://client.example.test/callback?x=1',
      'http://client.example.test/callback',
      'javascript:alert(1)',
    ]) {
      expect(await parse({ ...valid, redirect_uri })).toEqual({
        ok: false,
        page: 'invalid_redirect',
      });
    }
  });

  it('a missing or repeated redirect_uri never redirects', async () => {
    const { parse } = setup();
    const { redirect_uri: _omitted, ...without } = valid;
    expect(await parse(without)).toEqual({ ok: false, page: 'invalid_redirect' });
    expect(
      await parse({ ...valid, redirect_uri: [valid.redirect_uri, 'https://evil.example.test/cb'] }),
    ).toEqual({ ok: false, page: 'invalid_redirect' });
  });

  it('a loopback redirect matches on any port, and the presented address is the one kept', async () => {
    const { parse } = setup();
    const answer = await parse({ ...valid, redirect_uri: 'http://127.0.0.1:53211/cb' });
    if (!answer.ok || !('request' in answer)) throw new Error('not ok');
    expect(answer.request.redirectUri).toBe('http://127.0.0.1:53211/cb');
  });

  it('errors after the redirect is known go to it, with the error, state and iss', async () => {
    const { parse } = setup();
    const answer = await parse({ ...valid, response_type: 'token' });
    const { url, params } = await redirectOf(answer);
    expect(`${url.origin}${url.pathname}`).toBe('https://client.example.test/callback');
    expect(params.get('error')).toBe('unsupported_response_type');
    expect(params.get('state')).toBe('xyz');
    expect(params.get('iss')).toBe('https://app.example.test');
  });

  it('keeps the query a registered redirect already has', async () => {
    const { parse } = setup({
      ...CLIENT,
      redirectUris: ['https://client.example.test/cb?tenant=a'],
    });
    const { params } = await redirectOf(
      await parse({
        ...valid,
        redirect_uri: 'https://client.example.test/cb?tenant=a',
        response_type: 'x',
      }),
    );
    expect(params.get('tenant')).toBe('a');
    expect(params.get('error')).toBe('unsupported_response_type');
  });

  it('state and iss are on every redirect', async () => {
    const { parse } = setup();
    const cases: Array<[Record<string, string | string[]>, string]> = [
      [{ ...valid, response_type: 'token' }, 'unsupported_response_type'],
      [{ ...valid, response_type: undefined as never }, 'unsupported_response_type'],
      [{ ...valid, code_challenge_method: 'plain' }, 'invalid_request'],
      [{ ...valid, code_challenge: 'short' }, 'invalid_request'],
      [{ ...valid, scope: 'read admin' }, 'invalid_scope'],
      [{ ...valid, resource: 'https://other.example.test/mcp' }, 'invalid_target'],
      [{ ...valid, state: ['a', 'b'] }, 'invalid_request'],
    ];
    for (const [params, error] of cases) {
      const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
      const { params: out } = await redirectOf(await parse(clean as Record<string, string>));
      expect(out.get('error')).toBe(error);
      expect(out.get('iss')).toBe('https://app.example.test');
      if (!Array.isArray(params.state)) expect(out.get('state')).toBe('xyz');
    }
  });

  it('response_type must be code', async () => {
    const { parse } = setup();
    for (const response_type of ['token', 'id_token', 'code token', 'CODE', '']) {
      const { params } = await redirectOf(await parse({ ...valid, response_type }));
      expect(params.get('error')).toBe('unsupported_response_type');
    }
  });

  it('plain PKCE is refused', async () => {
    const { parse } = setup();
    for (const method of ['plain', 's256', '']) {
      const { params } = await redirectOf(await parse({ ...valid, code_challenge_method: method }));
      expect(params.get('error')).toBe('invalid_request');
    }
    const { code_challenge_method: _m, ...noMethod } = valid;
    expect((await redirectOf(await parse(noMethod))).params.get('error')).toBe('invalid_request');
  });

  it('a challenge that is not 43 base64url characters is refused', async () => {
    const { parse } = setup();
    for (const code_challenge of [
      '',
      CHALLENGE.slice(1),
      `${CHALLENGE}a`,
      `${CHALLENGE.slice(1)}+`,
      `${CHALLENGE.slice(1)}=`,
      `${CHALLENGE.slice(1)} `,
    ]) {
      const { params } = await redirectOf(await parse({ ...valid, code_challenge }));
      expect(params.get('error')).toBe('invalid_request');
    }
    const { code_challenge: _c, ...noChallenge } = valid;
    expect((await redirectOf(await parse(noChallenge))).params.get('error')).toBe(
      'invalid_request',
    );
  });

  it('scope: only offered words, none means every offered scope', async () => {
    const { parse } = setup();
    const some = await parse({ ...valid, scope: 'read  handoffs read' });
    if (!some.ok || !('request' in some)) throw new Error('not ok');
    expect(some.request.scopes).toEqual(['read', 'handoffs']);
    for (const scope of ['admin', 'read nope', '', ' ']) {
      expect((await redirectOf(await parse({ ...valid, scope }))).params.get('error')).toBe(
        'invalid_scope',
      );
    }
    const none = await parse(valid);
    if (!none.ok || !('request' in none)) throw new Error('not ok');
    expect(none.request.scopes).toEqual(['read', 'write', 'handoffs']);
  });

  it("the offered scopes are the instance's: a widened offer lets `admin` through", async () => {
    const resolveClient = vi.fn(async () => CLIENT);
    const query = new URLSearchParams({ ...valid, scope: 'read admin' });
    const answer = await parseAuthorizeQuery(query, {
      resolveClient,
      urls,
      offered: ['read', 'write', 'handoffs', 'admin'],
    });
    if (!answer.ok || !('request' in answer)) throw new Error('not ok');
    expect(answer.request.scopes).toEqual(['read', 'admin']);
  });

  it('resource with a trailing slash is accepted, absent means the resource', async () => {
    const { parse } = setup();
    for (const resource of ['https://app.example.test/mcp', 'https://app.example.test/mcp/']) {
      const answer = await parse({ ...valid, resource });
      if (!answer.ok || !('request' in answer)) throw new Error('not ok');
      expect(answer.request.resource).toBe('https://app.example.test/mcp');
    }
  });

  it('resource of another host, path or with two trailing slashes -> invalid_target', async () => {
    const { parse } = setup();
    for (const resource of [
      'https://other.example.test/mcp',
      'https://app.example.test/other',
      'https://app.example.test/mcp//',
      'http://app.example.test/mcp',
      'https://app.example.test',
      '',
    ]) {
      expect((await redirectOf(await parse({ ...valid, resource }))).params.get('error')).toBe(
        'invalid_target',
      );
    }
  });

  it('state is at most 500 characters; one longer is dropped from the answer', async () => {
    const { parse } = setup();
    const ok = await parse({ ...valid, state: 's'.repeat(500) });
    if (!ok.ok || !('request' in ok)) throw new Error('not ok');
    expect(ok.request.state).toBe('s'.repeat(500));

    const { params } = await redirectOf(await parse({ ...valid, state: 's'.repeat(501) }));
    expect(params.get('error')).toBe('invalid_request');
    expect(params.has('state')).toBe(false);
    expect(params.get('iss')).toBe('https://app.example.test');
  });

  it('no state is no state', async () => {
    const { parse } = setup();
    const { state: _s, ...noState } = valid;
    const answer = await parse(noState);
    if (!answer.ok || !('request' in answer)) throw new Error('not ok');
    expect(answer.request.state).toBeNull();
    const refused = await redirectOf(await parse({ ...noState, response_type: 'token' }));
    expect(refused.params.has('state')).toBe(false);
  });

  it('a repeated parameter is invalid_request', async () => {
    const { parse } = setup();
    for (const name of [
      'response_type',
      'code_challenge',
      'code_challenge_method',
      'scope',
      'resource',
    ]) {
      const value = (valid as Record<string, string>)[name] ?? 'read';
      const { params } = await redirectOf(await parse({ ...valid, [name]: [value, value] }));
      expect(params.get('error')).toBe('invalid_request');
    }
  });

  it('a repeated unknown parameter is ignored, a known unknown one too', async () => {
    const { parse } = setup();
    const answer = await parse({ ...valid, display: 'popup', prompt: 'none' });
    expect(answer.ok).toBe(true);
  });

  it('a dcr client carries its kind', async () => {
    const { parse } = setup({ ...CLIENT, clientId: 'dcr_x', kind: 'dcr' });
    const answer = await parse({ ...valid, client_id: 'dcr_x' });
    if (!answer.ok || !('request' in answer)) throw new Error('not ok');
    expect(answer.request.clientKind).toBe('dcr');
  });
});
