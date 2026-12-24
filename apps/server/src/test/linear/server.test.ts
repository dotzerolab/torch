import { afterEach, describe, expect, it } from 'vitest';
import {
  QUERIES,
  type QueryName,
  type QueryOptions,
  readingOrder,
} from '../../import/linear/queries.ts';
import {
  addComment,
  editIssue,
  forgetIssue,
  type LinearWorld,
  moveIssue,
  revokeTeam,
  smallWorld,
  trashIssue,
} from './fixtures.ts';
import { type FakeLinear, type Faults, isLoopbackAddress, startFakeLinear } from './server.ts';

const running: FakeLinear[] = [];
async function start(world: LinearWorld = smallWorld(), faults: Faults = {}) {
  const fake = await startFakeLinear(world, faults);
  running.push(fake);
  return fake;
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((fake) => fake.stop()));
});

type Answer = {
  status: number;
  headers: Headers;
  json: {
    data?: Record<string, unknown> | null;
    errors?: { message: string; extensions?: { code?: string } }[];
  };
};

function field<T>(answer: Answer, name: string): T {
  const data = answer.json.data;
  if (!data) throw new Error(`no data: ${JSON.stringify(answer.json.errors)}`);
  return data[name] as T;
}

async function post(
  fake: FakeLinear,
  key: string | null,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<Answer> {
  const response = await fetch(fake.http.apiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: key } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return {
    status: response.status,
    headers: response.headers,
    json: (await response.json()) as Answer['json'],
  };
}

/** Reads every page of one step of the reading order. */
async function readAll(
  fake: FakeLinear,
  key: string,
  name: QueryName,
  options: QueryOptions,
  first?: number,
) {
  const definition = QUERIES[name];
  const items: ReturnType<typeof definition.parse>['items'] = [];
  let after: string | null = null;
  let pages = 0;
  for (;;) {
    const variables: Record<string, unknown> = { ...definition.variables(options) };
    if (definition.pageSize > 0)
      Object.assign(variables, { first: first ?? definition.pageSize, after });
    const answer = await post(fake, key, definition.document, variables);
    expect(answer.json.errors, `${name}: ${JSON.stringify(answer.json.errors)}`).toBeUndefined();
    const page = definition.parse(answer.json.data);
    items.push(...page.items);
    pages++;
    if (!page.hasNextPage) return { items, pages };
    after = page.endCursor;
  }
}

describe('stand-in for Linear', () => {
  it('listens on the loopback address only, and refuses to be started anywhere else', async () => {
    const fake = await start();
    expect(new URL(fake.http.apiUrl).hostname).toBe('127.0.0.1');
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    for (const host of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.1', 'example.test', '']) {
      expect(isLoopbackAddress(host), host).toBe(false);
      await expect(startFakeLinear(smallWorld(), {}, { host })).rejects.toThrow(/loopback/);
    }
  });

  it('pages by cursor', async () => {
    const fake = await start();
    const { items, pages } = await readAll(
      fake,
      fake.keys.owner,
      'issues',
      { teamId: 'team-eng' },
      10,
    );
    expect(items).toHaveLength(22);
    expect(pages).toBe(3);
    expect(new Set(items.map((i) => i.externalId)).size).toBe(22);
    // The same order every time, oldest first.
    const again = await readAll(fake, fake.keys.owner, 'issues', { teamId: 'team-eng' }, 100);
    expect(again.pages).toBe(1);
    expect(again.items.map((i) => i.externalId)).toEqual(items.map((i) => i.externalId));
  });

  it('refuses a page larger than 250 and defaults to 50', async () => {
    const fake = await start();
    const big = await post(
      fake,
      fake.keys.owner,
      'query($first:Int){ issues(first:$first){ nodes { id } } }',
      { first: 251 },
    );
    expect(big.json.errors?.[0]?.message).toMatch(/250/);
    const unset = await post(fake, fake.keys.owner, '{ comments { nodes { id } } }');
    expect(field<{ nodes: unknown[] }>(unset, 'comments').nodes).toHaveLength(50);
  });

  it('hides archived without the flag', async () => {
    const fake = await start();
    const query = `query($archived: Boolean){ issues(first: 100, includeArchived: $archived, filter: { team: { id: { eq: "team-eng" } } }) { nodes { id trashed archivedAt } } }`;
    const hidden = await post(fake, fake.keys.owner, query, { archived: false });
    const shown = await post(fake, fake.keys.owner, query, { archived: true });
    const count = (a: Answer) => field<{ nodes: unknown[] }>(a, 'issues').nodes.length;
    expect(count(hidden)).toBe(19);
    expect(count(shown)).toBe(22);
    const trashed = field<{ nodes: { trashed: boolean; archivedAt: string | null }[] }>(
      shown,
      'issues',
    ).nodes.filter((n) => n.trashed);
    expect(trashed).toHaveLength(1);
    expect(trashed[0]?.archivedAt).not.toBeNull();
  });

  it('private teams only for a key that sees them', async () => {
    const fake = await start();
    const teamsOf = async (key: string) =>
      (await readAll(fake, key, 'teams', {})).items
        .map((i) => (i.payload as { key: string }).key)
        .sort();
    expect(await teamsOf(fake.keys.owner)).toEqual(['ENG', 'LAB', 'LONGKEYED', 'OLD', 'OPS']);
    expect(await teamsOf(fake.keys.outsider)).toEqual(['ENG', 'LONGKEYED', 'OLD']);
    // A team that is not visible has no objects for that key, and nothing says that it exists.
    const hidden = await readAll(fake, fake.keys.outsider, 'issues', { teamId: 'team-ops' });
    expect(hidden.items).toEqual([]);
    const asked = await post(fake, fake.keys.outsider, '{ issue(id: "iss-ops-1") { id } }');
    expect(asked.json.data?.issue ?? null).toBeNull();
    // The project of two teams shows only the one the key sees.
    const projects = await readAll(fake, fake.keys.outsider, 'projects', {
      teamIds: ['team-eng', 'team-ops'],
    });
    const bridge = projects.items.find((i) => i.externalId === 'prj-bridge');
    const bridgeTeams = (bridge?.payload ?? {}) as { teams?: { nodes: { id: string }[] } };
    expect(bridgeTeams.teams?.nodes.map((t) => t.id)).toEqual(['team-eng']);
    expect(projects.items.find((i) => i.externalId === 'prj-harbor')).toBeUndefined();
    // A restricted sub-team is visible to members of its parent.
    const lab = (await readAll(fake, fake.keys.for('farah'), 'teams', {})).items.map(
      (i) => i.externalId,
    );
    expect(lab).toContain('team-lab');
  });

  it('a key limited to some teams sees only those', async () => {
    const fake = await start();
    const key = fake.keys.for('ada', { teamIds: ['team-eng'] });
    const teams = await readAll(fake, key, 'teams', {});
    expect(teams.items.map((i) => i.externalId)).toEqual(['team-eng']);
  });

  it('answers 401 to an unknown key, to no key, and to a key with Bearer in front', async () => {
    const fake = await start();
    const query = '{ viewer { id } }';
    expect((await post(fake, 'not-a-key', query)).status).toBe(401);
    expect((await post(fake, null, query)).status).toBe(401);
    const bearer = await post(fake, `Bearer ${fake.keys.owner}`, query);
    expect(bearer.status).toBe(401);
    expect(bearer.json.errors?.[0]?.extensions?.code).toBe('AUTHENTICATION_ERROR');
    expect((await post(fake, fake.keys.owner, query)).status).toBe(200);
  });

  it('refuses anything that is not a query', async () => {
    const fake = await start();
    const answer = await post(
      fake,
      fake.keys.owner,
      'mutation { issueDelete(id: "x") { success } }',
    );
    expect(answer.status).toBe(400);
    expect(fake.requests.at(-1)?.operation).toBe('mutation');
    expect(fake.world.issues).toHaveLength(40);
  });

  it('refuses a query above 10,000 points like Linear does', async () => {
    const fake = await start();
    const heavy =
      '{ issues(first: 250) { nodes { id subscribers(first: 250) { nodes { id } } stateHistory(last: 250) { nodes { id } } } } }';
    const answer = await post(fake, fake.keys.owner, heavy);
    expect(answer.status).toBe(400);
    expect(answer.json.errors?.[0]?.extensions?.code).toBe('QUERY_TOO_COMPLEX');
  });

  it('sends the limits of the account in the headers of every answer', async () => {
    const fake = await start();
    const first = await post(fake, fake.keys.owner, '{ viewer { id } }');
    const second = await post(fake, fake.keys.owner, '{ viewer { id } }');
    expect(first.headers.get('x-ratelimit-requests-limit')).toBe('2500');
    expect(Number(first.headers.get('x-ratelimit-requests-remaining'))).toBe(2499);
    expect(Number(second.headers.get('x-ratelimit-requests-remaining'))).toBe(2498);
    expect(first.headers.get('x-ratelimit-complexity-limit')).toBe('3000000');
    expect(Number(first.headers.get('x-ratelimit-requests-reset'))).toBeGreaterThan(Date.now());
    expect(Number(first.headers.get('x-complexity'))).toBeGreaterThan(0);
  });

  it('reads every document of the reading order to the end, with the exact counts of the world', async () => {
    const fake = await start();
    const teamIds = fake.world.teams.map((t) => t.id);
    const seen = new Map<string, Set<string>>();
    for (const step of readingOrder(teamIds)) {
      const options: QueryOptions = { teamId: step.teamId, teamIds };
      const { items } = await readAll(fake, fake.keys.owner, step.query, options);
      for (const item of items) {
        const set = seen.get(item.kind) ?? new Set<string>();
        set.add(item.externalId);
        seen.set(item.kind, set);
      }
    }
    const count = (kind: string) => seen.get(kind)?.size ?? 0;
    expect({
      user: count('user'),
      team: count('team'),
      membership: count('membership'),
      state: count('state'),
      label: count('label'),
      cycle: count('cycle'),
      project: count('project'),
      milestone: count('milestone'),
      project_update: count('project_update'),
      initiative: count('initiative'),
      initiative_update: count('initiative_update'),
      initiative_project: count('initiative_project'),
      document: count('document'),
      issue: count('issue'),
      relation: count('relation'),
      comment: count('comment'),
      link: count('link'),
      view: count('view'),
      template: count('template'),
    }).toEqual({
      user: 8,
      team: 5,
      membership: 14,
      state: 22,
      label: 12,
      cycle: 7,
      project: 4,
      milestone: 5,
      project_update: 4,
      initiative: 2,
      initiative_update: 2,
      initiative_project: 3,
      document: 7,
      issue: 40,
      relation: 9,
      comment: 60,
      link: 6,
      view: 6,
      template: 6,
    });
  });

  it('keeps what is personal to somebody else out of the answers', async () => {
    const fake = await start();
    const views = (await readAll(fake, fake.keys.outsider, 'customViews', {})).items.map(
      (i) => i.externalId,
    );
    expect(views).not.toContain('view-personal');
    expect(views).toContain('view-workspace');
    const documents = (await readAll(fake, fake.keys.outsider, 'documents', {})).items.map(
      (i) => i.externalId,
    );
    expect(documents).not.toContain('doc-personal');
    expect(documents).not.toContain('doc-ops');
    expect(documents).toContain('doc-workspace');
  });

  it('counts the issues of a team the way the team does, trash apart', async () => {
    const fake = await start();
    const { items } = await readAll(fake, fake.keys.owner, 'teams', {});
    const count = (id: string) =>
      ((items.find((i) => i.externalId === id)?.payload ?? {}) as { issueCount?: number })
        .issueCount;
    expect(count('team-eng')).toBe(21);
    expect(count('team-ops')).toBe(8);
    expect(count('team-long')).toBe(3);
  });

  it('gives the issue with many subscribers a first page of 20 and the rest on request', async () => {
    const fake = await start();
    const { items } = await readAll(fake, fake.keys.owner, 'issues', { teamId: 'team-eng' });
    const many = items.find((i) => (i.payload as { title: string }).title === 'Subscribed by many');
    const subscribers = (
      (many?.payload ?? {}) as {
        subscribers: { nodes: unknown[]; pageInfo: { hasNextPage: boolean } };
      }
    ).subscribers;
    expect(subscribers.nodes).toHaveLength(20);
    expect(subscribers.pageInfo.hasNextPage).toBe(true);
    const rest = await readAll(
      fake,
      fake.keys.owner,
      'issueSubscribers',
      { issueId: many?.externalId },
      10,
    );
    expect(rest.items).toHaveLength(23);
    expect(rest.pages).toBe(3);
  });

  describe('files', () => {
    it('are served on a second local host, to the same key only', async () => {
      const fake = await start();
      expect(new URL(fake.fileUrl('pixel.png')).hostname).toBe('127.0.0.1');
      expect(new URL(fake.fileUrl('pixel.png')).port).not.toBe(new URL(fake.url).port);
      expect(fake.http.fileHosts).toContain(new URL(fake.fileUrl('pixel.png')).host);
      const without = await fetch(fake.fileUrl('pixel.png'));
      expect(without.status).toBe(401);
      const ok = await fetch(fake.fileUrl('pixel.png'), {
        headers: { authorization: fake.keys.owner },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toBe('image/png');
      expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(20);
      const gone = await fetch(fake.fileUrl('gone.png'), {
        headers: { authorization: fake.keys.owner },
      });
      expect(gone.status).toBe(404);
      const html = await fetch(fake.fileUrl('x.png'), {
        headers: { authorization: fake.keys.owner },
      });
      expect(html.headers.get('content-type')).toBe('image/png');
      expect(await html.text()).toContain('<script>');
      const video = await fetch(fake.fileUrl('demo.mp4'), {
        headers: { authorization: fake.keys.owner },
      });
      expect((await video.arrayBuffer()).byteLength).toBe(30 * 1024 * 1024);
      expect(fake.fileRequests.length).toBeGreaterThanOrEqual(5);
    });

    it('are named by address in the texts that refer to them', async () => {
      const fake = await start();
      const { items } = await readAll(fake, fake.keys.owner, 'issues', { teamId: 'team-eng' });
      const text = JSON.stringify(items);
      expect(text).toContain(fake.fileUrl('pixel.png'));
      expect(text).not.toContain('FILES://');
    });
  });

  describe('faults', () => {
    it('answers 429 with Retry-After, and with RATELIMITED in the body', async () => {
      const fake = await start(smallWorld(), {
        intercept: (r) => (r.n === 1 ? { rateLimited: { retryAfter: 7 } } : undefined),
      });
      const limited = await post(fake, fake.keys.owner, '{ viewer { id } }');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('7');
      expect(limited.json.errors?.[0]?.extensions?.code).toBe('RATELIMITED');
      expect((await post(fake, fake.keys.owner, '{ viewer { id } }')).status).toBe(200);
    });

    it('answers a chosen status, drops the connection, redirects, and cuts a slow body', async () => {
      const faults: Faults = {};
      const fake = await start(smallWorld(), faults);
      faults.intercept = () => ({ status: 502, body: 'bad gateway' });
      const bad = await fetch(fake.http.apiUrl, {
        method: 'POST',
        body: '{}',
        headers: { authorization: fake.keys.owner },
      });
      expect(bad.status).toBe(502);
      faults.intercept = () => ({ destroy: true });
      await expect(
        fetch(fake.http.apiUrl, {
          method: 'POST',
          body: '{}',
          headers: { authorization: fake.keys.owner },
        }),
      ).rejects.toThrow();
      const other = await start(smallWorld());
      faults.intercept = () => ({ redirect: other.http.apiUrl });
      const redirected = await fetch(fake.http.apiUrl, {
        method: 'POST',
        body: '{}',
        headers: { authorization: fake.keys.owner },
        redirect: 'manual',
      });
      expect(redirected.status).toBe(307);
      expect(redirected.headers.get('location')).toBe(other.http.apiUrl);
      expect(other.requests).toHaveLength(0);
    });

    it('can answer with data and errors together, and quote the key and the request in an error', async () => {
      const faults: Faults = {};
      const fake = await start(smallWorld(), faults);
      faults.intercept = () => ({ partial: true });
      const partial = await post(fake, fake.keys.owner, '{ viewer { id } }');
      expect(partial.status).toBe(200);
      expect(partial.json.data).not.toBeNull();
      expect(partial.json.errors?.length).toBeGreaterThan(0);
      faults.intercept = () => ({ echo: { status: 400, text: 'TEXT-OF-AN-ANSWER' } });
      const echo = await post(fake, fake.keys.owner, '{ viewer { id } }');
      const text = JSON.stringify(echo.json);
      expect(text).toContain(fake.keys.owner);
      expect(text).toContain('TEXT-OF-AN-ANSWER');
    });

    it('can report a low reserve and an invalid cursor', async () => {
      const faults: Faults = { now: () => 1_000_000 };
      const fake = await start(smallWorld(), faults);
      faults.intercept = () => ({
        quota: { requestsRemaining: 90, complexityRemaining: 1_000, resetInMs: 5_000 },
      });
      const low = await post(fake, fake.keys.owner, '{ viewer { id } }');
      expect(low.headers.get('x-ratelimit-requests-remaining')).toBe('90');
      expect(low.headers.get('x-ratelimit-requests-reset')).toBe('1005000');
      faults.intercept = undefined;
      faults.expireCursors = true;
      const stale = await post(
        fake,
        fake.keys.owner,
        '{ issues(first: 2, after: "anything") { nodes { id } } }',
      );
      expect(stale.json.errors?.[0]?.message).toMatch(/cursor/i);
    });

    it('can repeat the last item of a page at the start of the next, and tell the test after each answer', async () => {
      const seen: number[] = [];
      const faults: Faults = { overlap: 1, afterAnswer: (r) => seen.push(r.n) };
      const fake = await start(smallWorld(), faults);
      const { items } = await readAll(fake, fake.keys.owner, 'issues', { teamId: 'team-ops' }, 3);
      expect(items.length).toBeGreaterThan(8);
      expect(new Set(items.map((i) => i.externalId)).size).toBe(8);
      expect(seen.length).toBeGreaterThan(2);
    });
  });

  describe('changes while somebody reads', () => {
    it('editIssue, trashIssue, forgetIssue, moveIssue, addComment and revokeTeam change what the next answer says', async () => {
      const world = smallWorld();
      const fake = await start(world);
      const titleOf = async (id: string) => {
        const a = await post(
          fake,
          fake.keys.owner,
          `{ issue(id: "${id}") { title updatedAt trashed team { key } identifier previousIdentifiers } }`,
        );
        return (a.json.data?.issue ?? null) as {
          title: string;
          updatedAt: string;
          trashed: boolean;
          team: { key: string };
          identifier: string;
          previousIdentifiers: string[];
        } | null;
      };
      const before = await titleOf('iss-eng-1');
      editIssue(world, 'iss-eng-1', { title: 'Renamed' });
      const edited = await titleOf('iss-eng-1');
      expect(edited?.title).toBe('Renamed');
      expect((edited?.updatedAt ?? '') > (before?.updatedAt ?? '')).toBe(true);

      trashIssue(world, 'iss-eng-2');
      expect((await titleOf('iss-eng-2'))?.trashed).toBe(true);
      forgetIssue(world, 'iss-eng-2');
      expect(await titleOf('iss-eng-2')).toBeNull();

      moveIssue(world, 'iss-eng-3', 'team-ops');
      expect(await titleOf('iss-eng-3')).toMatchObject({
        team: { key: 'OPS' },
        identifier: 'OPS-9',
        previousIdentifiers: ['ENG-3'],
      });

      addComment(world, 'iss-eng-1', 'A late comment');
      const comments = await readAll(fake, fake.keys.owner, 'issueComments', {
        teamId: 'team-eng',
      });
      expect(
        comments.items.some((i) => (i.payload as { body: string }).body === 'A late comment'),
      ).toBe(true);

      revokeTeam(world, 'ada', 'team-ops');
      revokeTeam(world, 'ada', 'team-lab');
      const teams = (await readAll(fake, fake.keys.owner, 'teams', {})).items
        .map((i) => i.externalId)
        .sort();
      expect(teams).toEqual(['team-eng', 'team-long', 'team-old']);
    });
  });
});
