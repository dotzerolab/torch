import { describe, expect, it } from 'vitest';
import type { ServiceCaller } from './auth.ts';
import { createTokenRateLimit } from './rate-limit.ts';

const caller = (tokenId: string, rateLimitPerMinute = 300): ServiceCaller => ({
  actor: {
    workspaceId: '00000000-0000-4000-8000-0000000000a1',
    memberId: '20000000-0000-4000-8000-0000000000a1',
    role: 'guest',
    teamIds: new Set(),
    client: 'api',
  },
  accountId: '20000000-0000-4000-8000-0000000000a1',
  tokenId,
  rateLimitPerMinute,
});

describe('the per-token rate limit', () => {
  it('the 301st request in a minute answers 429 with Retry-After, the next window works, another token is not affected', async () => {
    const clock = { at: 1_000_000 };
    const limit = createTokenRateLimit({ now: () => clock.at });
    const one = caller('token-one');
    const two = caller('token-two');

    for (let n = 0; n < 300; n++) expect(limit(one), `request ${n + 1}`).toBeNull();
    const blocked = limit(one);

    expect(blocked?.status).toBe(429);
    expect(Number(blocked?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(blocked?.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(blocked?.headers.get('cache-control')).toBe('no-store');
    expect(await blocked?.json()).toMatchObject({ error: 'rate_limited' });
    expect(limit(two)).toBeNull();
    clock.at += 60_001;
    expect(limit(one)).toBeNull();
  });

  it('a per-token limit of 5 is honoured, and a limit of 6000 is too', () => {
    const clock = { at: 5_000 };
    const limit = createTokenRateLimit({ now: () => clock.at });
    const small = caller('small', 5);
    const large = caller('large', 6000);

    const smallAnswers = Array.from({ length: 7 }, () => limit(small)?.status ?? null);
    for (let n = 0; n < 6000; n++) expect(limit(large)).toBeNull();

    expect(smallAnswers).toEqual([null, null, null, null, null, 429, 429]);
    expect(limit(large)?.status).toBe(429);
  });

  it('the 429 body is { error, message } and never carries the token id', async () => {
    const limit = createTokenRateLimit({ now: () => 1 });
    const one = caller('a-token-id-that-must-not-leak', 1);
    limit(one);

    const blocked = limit(one);

    const body = (await blocked?.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['error', 'message']);
    expect(JSON.stringify(body)).not.toContain('a-token-id-that-must-not-leak');
  });

  it('a blocked request is not counted, so retrying cannot extend the block', () => {
    const clock = { at: 0 };
    const limit = createTokenRateLimit({ now: () => clock.at });
    const one = caller('one', 2);
    limit(one);
    limit(one);
    for (let n = 0; n < 50; n++) expect(limit(one)?.status).toBe(429);

    clock.at += 60_001;

    expect(limit(one)).toBeNull();
    expect(limit(one)).toBeNull();
    expect(limit(one)?.status).toBe(429);
  });
});
