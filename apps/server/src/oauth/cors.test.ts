import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { oauthCors } from './cors.ts';

const LISTED = 'https://app.client.test';

function setup(allowed: readonly string[] = [LISTED]) {
  const app = new Hono();
  app.use('/oauth/token', oauthCors(allowed));
  app.post('/oauth/token', (c) => c.json({ ok: true }));
  const call = (method: string, headers: Record<string, string> = {}) =>
    app.request('http://app.example.test/oauth/token', { method, headers });
  return { call };
}

describe('oauthCors', () => {
  it('a listed origin gets its own origin back on the answer, and no credentials header', async () => {
    const { call } = setup();
    const res = await call('POST', { origin: LISTED });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(LISTED);
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('a preflight from a listed origin is 204 and allows POST and OPTIONS only', async () => {
    const { call } = setup();
    const res = await call('OPTIONS', {
      origin: LISTED,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(LISTED);
    expect(res.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(res.headers.get('access-control-allow-headers')).toMatch(/content-type/i);
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(Number(res.headers.get('access-control-max-age'))).toBeGreaterThan(0);
  });

  it('an origin that is not listed gets no CORS header, on the answer or the preflight', async () => {
    const { call } = setup();
    for (const origin of [
      'https://evil.example.test',
      'https://app.client.test.evil.test',
      'null',
      'http://app.client.test',
    ]) {
      const post = await call('POST', { origin });
      expect(post.headers.get('access-control-allow-origin'), origin).toBeNull();
      const preflight = await call('OPTIONS', { origin, 'access-control-request-method': 'POST' });
      expect(preflight.headers.get('access-control-allow-origin'), origin).toBeNull();
      expect(preflight.status).not.toBe(204);
    }
  });

  it('with no list, no origin is allowed', async () => {
    const { call } = setup([]);
    expect(
      (await call('POST', { origin: LISTED })).headers.get('access-control-allow-origin'),
    ).toBeNull();
    expect((await call('OPTIONS', { origin: LISTED })).status).not.toBe(204);
  });

  it('a request without an Origin is not touched', async () => {
    const { call } = setup();
    const res = await call('POST');
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
