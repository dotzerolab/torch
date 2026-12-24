import { afterEach, describe, expect, it } from 'vitest';
import { smallWorld } from '../../test/linear/fixtures.ts';
import { type FakeLinear, type Faults, startFakeLinear } from '../../test/linear/server.ts';
import { inspectKey } from './inspect.ts';

let fake: FakeLinear;
let faults: Faults;
const slept: number[] = [];
const CLOCK = 1_700_000_000_000;
const quick = {
  sleep: async (ms: number) => void slept.push(ms),
  now: () => CLOCK,
  requestTimeoutMs: 2_000,
};

async function start() {
  faults = { now: () => CLOCK };
  fake = await startFakeLinear(smallWorld(), faults);
}
afterEach(async () => {
  slept.length = 0;
  await fake.stop();
});

describe('inspectKey', () => {
  it('lists the organization, the owner of the key and the teams it sees', async () => {
    await start();
    const result = await inspectKey(fake.http, fake.keys.owner, quick);
    expect(result).toEqual({
      ok: true,
      org: { id: 'org-orchard', name: 'Orchard', urlKeys: ['orchard', 'orchard-old'] },
      owner: { name: 'Ada Okafor', email: 'ada.okafor@example.test', admin: true },
      teams: [
        {
          id: 'team-eng',
          key: 'ENG',
          name: 'Engineering',
          visibility: 'public',
          issues: 21,
          members: 4,
          retired: false,
        },
        {
          id: 'team-ops',
          key: 'OPS',
          name: 'Operations',
          visibility: 'private',
          issues: 8,
          members: 3,
          retired: false,
        },
        {
          id: 'team-lab',
          key: 'LAB',
          name: 'Lab',
          visibility: 'restricted',
          issues: 3,
          members: 2,
          retired: false,
        },
        {
          id: 'team-old',
          key: 'OLD',
          name: 'Archive Crew',
          visibility: 'public',
          issues: 4,
          members: 2,
          retired: true,
        },
        {
          id: 'team-long',
          key: 'LONGKEYED',
          name: 'Long Key Team',
          visibility: 'public',
          issues: 3,
          members: 2,
          retired: false,
        },
      ],
    });
  });

  it('private team absent for a key that does not see it', async () => {
    await start();
    const result = await inspectKey(fake.http, fake.keys.outsider, quick);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.teams.map((t) => t.key)).toEqual(['ENG', 'OLD', 'LONGKEYED']);
    expect(result.owner).toEqual({
      name: 'Ben Lindqvist',
      email: 'ben.lindqvist@example.test',
      admin: false,
    });
    // Nothing in the answer says that the other teams exist.
    expect(JSON.stringify(result)).not.toMatch(/OPS|Operations|LAB/);
  });

  it('a key limited to some teams lists only those', async () => {
    await start();
    const key = fake.keys.for('ada', { teamIds: ['team-eng'] });
    const result = await inspectKey(fake.http, key, quick);
    expect(result.ok && result.teams.map((t) => t.key)).toEqual(['ENG']);
  });

  it('wrong key', async () => {
    await start();
    expect(await inspectKey(fake.http, 'a-key-nobody-has', quick)).toEqual({
      ok: false,
      code: 'unauthorized',
    });
    faults.intercept = () => ({ status: 403 });
    expect(await inspectKey(fake.http, fake.keys.owner, quick)).toEqual({
      ok: false,
      code: 'unauthorized',
    });
  });

  it('server down', async () => {
    await start();
    const http = fake.http;
    await fake.stop();
    expect(await inspectKey(http, fake.keys.owner, quick)).toEqual({
      ok: false,
      code: 'unreachable',
    });
    // A short wait, not the long one of a whole run: the person is looking at the screen.
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3_000);
    fake = await startFakeLinear(smallWorld());
  });

  it('a service that answers with errors or rubbish is unreachable', async () => {
    await start();
    for (const fault of [{ status: 502 }, { badJson: true as const }, { partial: true as const }]) {
      faults.intercept = () => fault;
      expect(await inspectKey(fake.http, fake.keys.owner, quick), JSON.stringify(fault)).toEqual({
        ok: false,
        code: 'unreachable',
      });
    }
  });

  describe('when the account is busy', () => {
    it('short limits that come again and again end in busy, after the little time there is', async () => {
      await start();
      faults.intercept = () => ({ rateLimited: { retryAfter: 1 } });
      expect(await inspectKey(fake.http, fake.keys.owner, quick)).toEqual({
        ok: false,
        code: 'busy',
      });
      expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5_000);
    });

    const extraTeams = () => {
      for (let i = 0; i < 14; i++) {
        fake.world.teams.push({
          id: `team-extra-${i}`,
          archivedAt: null,
          key: `X${String(i).padStart(2, '0')}`,
          name: `Extra ${i}`,
          visibility: 'public',
          retiredAt: null,
          createdAt: `2025-06-${String(i + 10).padStart(2, '0')}T09:00:00.000Z`,
        });
      }
    };

    it('a limit with a long Retry-After answers busy at once', async () => {
      await start();
      faults.intercept = () => ({ rateLimited: { retryAfter: 600 } });
      expect(await inspectKey(fake.http, fake.keys.owner, quick)).toEqual({
        ok: false,
        code: 'busy',
      });
      expect(slept).toEqual([]);
      expect(fake.requests).toHaveLength(1);
    });

    it('a limit with no Retry-After answers busy at once', async () => {
      await start();
      faults.intercept = () => ({ rateLimited: {} });
      expect(await inspectKey(fake.http, fake.keys.owner, quick)).toEqual({
        ok: false,
        code: 'busy',
      });
      expect(slept).toEqual([]);
      expect(fake.requests).toHaveLength(1);
    });

    it('a low reserve after the first of two pages answers busy at once', async () => {
      await start();
      extraTeams();
      faults.intercept = (r) =>
        r.n === 1 ? { quota: { requestsRemaining: 3, resetInMs: 3_000_000 } } : undefined;
      expect(await inspectKey(fake.http, fake.keys.owner, quick)).toEqual({
        ok: false,
        code: 'busy',
      });
      expect(slept).toEqual([]);
      expect(fake.requests).toHaveLength(1);
    });

    it('a short wait is taken: the check goes on', async () => {
      await start();
      extraTeams();
      faults.intercept = (r) =>
        r.n === 1 ? { quota: { requestsRemaining: 3, resetInMs: 2_000 } } : undefined;
      const result = await inspectKey(fake.http, fake.keys.owner, quick);
      expect(result.ok).toBe(true);
      expect(slept).toEqual([2_000]);
    });
  });

  it('a service that keeps giving the same cursor is unreachable, not an endless read', async () => {
    await start();
    const stuck = JSON.stringify({
      data: {
        viewer: { id: 'u', name: 'N', email: 'n@example.test', admin: false, owner: false },
        organization: { id: 'o', name: 'O', urlKey: 'o', previousUrlKeys: [] },
        teams: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same' } },
      },
    });
    faults.intercept = () => ({ status: 200, body: stuck });
    expect(await inspectKey(fake.http, fake.keys.owner, quick)).toEqual({
      ok: false,
      code: 'unreachable',
    });
    expect(fake.requests.length).toBeLessThanOrEqual(3);
  });

  it('reads every page of teams, ten at a time', async () => {
    await start();
    for (let i = 0; i < 14; i++) {
      fake.world.teams.push({
        id: `team-extra-${i}`,
        archivedAt: null,
        key: `X${String(i).padStart(2, '0')}`,
        name: `Extra ${i}`,
        visibility: 'public',
        retiredAt: null,
        createdAt: `2025-06-${String(i + 10).padStart(2, '0')}T09:00:00.000Z`,
      });
    }
    const result = await inspectKey(fake.http, fake.keys.owner, quick);
    expect(result.ok && result.teams).toHaveLength(19);
    expect(result.ok && new Set(result.teams.map((t) => t.id)).size).toBe(19);
    expect(fake.requests).toHaveLength(2);
  });

  it('does not keep the key in what it returns, and sends it bare', async () => {
    await start();
    const result = await inspectKey(fake.http, fake.keys.owner, quick);
    expect(JSON.stringify(result)).not.toContain(fake.keys.owner);
    expect(fake.requests[0]?.headers.authorization).toBe(fake.keys.owner);
  });
});
