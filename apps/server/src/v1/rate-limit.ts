// The request limit of one token, per minute, counted in this process (like every other limit: one instance
// per customer). Each token has its own count, keyed by its id, and its own ceiling (1 to 6000, 300 by default),
// chosen when it was made. A rate limit by address would punish the wrong party here: an integrator sits behind one
// address, and a new token during a rotation must not be locked out because the old one keeps retrying.
// `/mcp` counts its callers the same way (`createTokenLimiter`); only the refusal it sends differs.
import { createRateLimiter, type RateLimitResult } from '../auth/rate-limit.ts';
import type { ServiceCaller } from './auth.ts';
import { v1Error } from './envelope.ts';

const WINDOW_MS = 60_000;

type Limited = { tokenId: string; rateLimitPerMinute: number };

/** The count behind a token limit: `hit` records one call of the token and says whether it may go on. */
export function createTokenLimiter(
  opts: { now?: () => number } = {},
): (caller: Limited) => RateLimitResult {
  // One limiter per distinct ceiling: a limiter has one limit, tokens with the same limit share it, and a key is a token.
  const limiters = new Map<number, ReturnType<typeof createRateLimiter>>();

  return (caller) => {
    let limiter = limiters.get(caller.rateLimitPerMinute);
    if (!limiter) {
      limiter = createRateLimiter({
        limit: caller.rateLimitPerMinute,
        windowMs: WINDOW_MS,
        now: opts.now,
      });
      limiters.set(caller.rateLimitPerMinute, limiter);
    }
    return limiter.hit(caller.tokenId);
  };
}

/** `null` lets the request through; otherwise the 429 to send, with `Retry-After` in whole seconds. */
export function createTokenRateLimit(
  opts: { now?: () => number } = {},
): (caller: ServiceCaller) => Response | null {
  const limiter = createTokenLimiter(opts);
  return (caller) => {
    const result = limiter(caller);
    if (result.allowed) return null;
    const response = v1Error('rate_limited', 429);
    response.headers.set('Retry-After', String(result.retryAfterSeconds));
    return response;
  };
}
