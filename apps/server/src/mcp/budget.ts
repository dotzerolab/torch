// The budget of one person across every tool, whatever the token. The write limits of the app live in its REST routes,
// not in the services, so a tool that calls a service would skip them, and one person holding twenty tokens could make
// twenty times the calls. Here the key is the person (`workspaceId:memberId`): a tool without `readOnlyHint` counts
// against the write number of the app; a tool that scans (marked below, in one place) counts against the number the
// search route uses. A plain read counts against neither (the per-token limit of the endpoint still applies).
import type { ToolDefinition } from '@torch/mcp';
import { createRateLimiter, type RateLimitResult } from '../auth/rate-limit.ts';
import { WRITE_WINDOW_MS, WRITES_PER_MINUTE } from '../issues/http.ts';
import { SEARCHES_PER_MINUTE } from '../search/routes.ts';
import type { McpCaller } from '../tokens/authenticate.ts';

/** The tools that scan issues: each call costs the database as much as a search does. */
export const SCANNING_TOOLS: ReadonlySet<string> = new Set(['issue_search', 'view_run']);

export type ToolBudget = {
  /** Counts one call of `def` for the person and says whether it may run. A tool with no budget always may. */
  take(caller: McpCaller, def: Pick<ToolDefinition, 'name' | 'hints'>): RateLimitResult;
};

export function createToolBudget(opts: { now?: () => Date } = {}): ToolBudget {
  const clock = opts.now ? () => (opts.now as () => Date)().getTime() : undefined;
  const writes = createRateLimiter({
    limit: WRITES_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    ...(clock ? { now: clock } : {}),
  });
  const scans = createRateLimiter({
    limit: SEARCHES_PER_MINUTE,
    windowMs: WRITE_WINDOW_MS,
    ...(clock ? { now: clock } : {}),
  });
  return {
    take(caller, def) {
      const key = `${caller.actor.workspaceId}:${caller.actor.memberId}`;
      if (SCANNING_TOOLS.has(def.name)) return scans.hit(key);
      if (!def.hints.readOnlyHint) return writes.hit(key);
      return { allowed: true };
    },
  };
}
