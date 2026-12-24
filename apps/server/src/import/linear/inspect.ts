// Checks a key before anything is stored: whose it is, which organization it opens, and which teams it can see, with
// what each holds. This is what the admin sees when choosing the teams to bring over. A team the key cannot see is not
// in the answer, and nothing in the answer says that it exists.
import { z } from 'zod';
import type { ImportHttp } from '../phase.ts';
import { createLinearClient, type LinearClientOptions, LinearError } from './client.ts';

export type InspectedTeam = {
  id: string;
  key: string;
  name: string;
  visibility: 'public' | 'private' | 'restricted';
  /** Issues the team holds, archived ones included, the trash left out. */
  issues: number;
  members: number;
  retired: boolean;
};

export type InspectResult =
  | {
      ok: true;
      org: { id: string; name: string; urlKeys: string[] };
      owner: { name: string; email: string; admin: boolean };
      teams: InspectedTeam[];
    }
  | { ok: false; code: 'unauthorized' | 'unreachable' | 'busy' };

const team = z.looseObject({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  visibility: z.string().nullish(),
  retiredAt: z.string().nullish(),
  issueCount: z.number().nullish(),
  members: z.looseObject({ nodes: z.array(z.looseObject({ id: z.string() })) }).nullish(),
});

const answer = z.looseObject({
  viewer: z.looseObject({
    name: z.string(),
    email: z.string(),
    admin: z.boolean().nullish(),
    owner: z.boolean().nullish(),
  }),
  organization: z.looseObject({
    id: z.string(),
    name: z.string(),
    urlKey: z.string(),
    previousUrlKeys: z.array(z.string()).nullish(),
  }),
  teams: z.looseObject({ nodes: z.array(team) }),
});

/** A person at a screen is waiting: two short tries and at most this long in all, not the patience of a whole run. */
const QUICK_RETRIES_MS = [1_000, 2_000] as const;
const MAX_WAIT_MS = 5_000;
/** More pages than any workspace has teams; a service that never stops paging is not believed. */
const MAX_PAGES = 50;

export async function inspectKey(
  http: ImportHttp,
  key: string,
  options: Partial<Pick<LinearClientOptions, 'sleep' | 'now' | 'signal' | 'requestTimeoutMs'>> = {},
): Promise<InspectResult> {
  const client = createLinearClient({
    http,
    key,
    retryPausesMs: QUICK_RETRIES_MS,
    maxWaitMs: MAX_WAIT_MS,
    ...options,
  });
  try {
    let first: z.infer<typeof answer> | undefined;
    const teams: InspectedTeam[] = [];
    let after: string | null = null;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const page = await client.run('inspect', { after });
      const data = answer.parse(page.data);
      first ??= data;
      for (const t of data.teams.nodes) {
        teams.push({
          id: t.id,
          key: t.key,
          name: t.name,
          visibility:
            t.visibility === 'public' || t.visibility === 'restricted' ? t.visibility : 'private',
          issues: t.issueCount ?? 0,
          members: t.members?.nodes.length ?? 0,
          retired: t.retiredAt != null,
        });
      }
      if (!page.hasNextPage) break;
      // No cursor, or the one just used again: a service that would keep us reading for ever.
      if (!page.endCursor || page.endCursor === after) return { ok: false, code: 'unreachable' };
      after = page.endCursor;
    }
    if (!first) return { ok: false, code: 'unreachable' };
    return {
      ok: true,
      org: {
        id: first.organization.id,
        name: first.organization.name,
        urlKeys: [
          ...new Set([first.organization.urlKey, ...(first.organization.previousUrlKeys ?? [])]),
        ],
      },
      owner: {
        name: first.viewer.name,
        email: first.viewer.email,
        admin: first.viewer.admin === true || first.viewer.owner === true,
      },
      teams,
    };
  } catch (error) {
    if (error instanceof LinearError) {
      if (error.code === 'rate_limited') return { ok: false, code: 'busy' };
      return {
        ok: false,
        code:
          error.code === 'unauthorized' || error.code === 'forbidden'
            ? 'unauthorized'
            : 'unreachable',
      };
    }
    if (options.signal?.aborted) throw error;
    // An answer that is not what was asked for: nothing of it is kept.
    return { ok: false, code: 'unreachable' };
  }
}
