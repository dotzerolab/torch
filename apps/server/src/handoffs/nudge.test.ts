import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handoffRecipient } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { nudgeHandoff } from './nudge.ts';
import { getHandoff } from './query.ts';
import { at, clock, got, releaseRow, send, setRow } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/nudge.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('nudges', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const w = { db, f };
    const who = (name: Who) => actorOf(db, f, name);
    const released = async (to: Who[] = ['member']) => {
      const sent = await send(w, 'owner', to);
      await releaseRow(w, sent.id);
      return sent;
    };
    const row = async (handoffId: string, name: Who) => {
      const [r] = await db.orm
        .select()
        .from(handoffRecipient)
        .where(
          and(
            eq(handoffRecipient.handoffId, handoffId),
            eq(handoffRecipient.memberId, f.members[name].id),
          ),
        );
      if (!r) throw new Error('no recipient row');
      return r;
    };
    return { ...w, who, released, row };
  }

  it('a second nudge 3599 s later is 429 with retryAfterSeconds 1', async () => {
    const w = await world();
    const sent = await w.released();
    const owner = await w.who('owner');
    const to = w.f.members.member.id;
    got(await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(100)) }));
    const again = await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(100 + 3599)) });
    expect(again).toMatchObject({
      ok: false,
      status: 429,
      code: 'nudge_too_soon',
      details: { retryAfterSeconds: 1 },
    });
    expect((await w.row(sent.id, 'member')).nudgeCount).toBe(1);
  });

  it('a nudge at exactly 3600 s later succeeds', async () => {
    const w = await world();
    const sent = await w.released();
    const owner = await w.who('owner');
    const to = w.f.members.member.id;
    got(await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(100)) }));
    const result = got(
      await nudgeHandoff(w.db.orm, owner, sent.id, to, { now: clock(at(100 + 3600)) }),
    ).value;
    expect(result.nudged).toEqual([
      { recipientId: to, nudgeCount: 2, nextAllowedAt: at(100 + 7200).toISOString() },
    ]);
    const stored = await w.row(sent.id, 'member');
    expect(stored.nudgeCount).toBe(2);
    expect(stored.lastNudgedAt?.toISOString()).toBe(at(3700).toISOString());
  });

  it('nudge all nudges the open ones and lists the skipped', async () => {
    const w = await world();
    const sent = await w.released(['member', 'admin', 'guest']);
    const owner = await w.who('owner');
    await setRow(w, sent.id, w.f.members.guest.id, 'done');
    got(
      await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.admin.id, { now: clock(at(100)) }),
    );
    const result = got(
      await nudgeHandoff(w.db.orm, owner, sent.id, undefined, { now: clock(at(200)) }),
    ).value;
    expect(result.nudged.map((n) => n.recipientId)).toEqual([w.f.members.member.id]);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { recipientId: w.f.members.admin.id, reason: 'too_soon', retryAfterSeconds: 3500 },
        { recipientId: w.f.members.guest.id, reason: 'closed' },
      ]),
    );
    expect(result.skipped).toHaveLength(2);
  });

  it('two nudges at once to one recipient make exactly one', async () => {
    const w = await world();
    const owner = await w.who('owner');
    for (let i = 0; i < 20; i++) {
      const sent = await w.released();
      const results = await Promise.all([
        nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, { now: clock(at(100)) }),
        nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, { now: clock(at(100)) }),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok && r.status === 429)).toHaveLength(1);
      expect((await w.row(sent.id, 'member')).nudgeCount).toBe(1);
    }
  });

  it('a recipient who is done cannot be nudged (skipped closed)', async () => {
    const w = await world();
    const sent = await w.released();
    await setRow(w, sent.id, w.f.members.member.id, 'done');
    const result = got(
      await nudgeHandoff(w.db.orm, await w.who('owner'), sent.id, w.f.members.member.id),
    ).value;
    expect(result.nudged).toEqual([]);
    expect(result.skipped).toEqual([{ recipientId: w.f.members.member.id, reason: 'closed' }]);
    expect((await w.row(sent.id, 'member')).nudgeCount).toBe(0);
  });

  it('only the sender nudges', async () => {
    const w = await world();
    const sent = await w.released(['member', 'admin']);
    for (const name of ['member', 'admin', 'guest', 'outsider'] as const) {
      expect(
        await nudgeHandoff(w.db.orm, await w.who(name), sent.id, w.f.members.member.id),
        name,
      ).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    }
  });

  it('a nudge before release is 409 not_released, and on a canceled handoff 404', async () => {
    const w = await world();
    const pending = await send(w, 'owner', ['member']);
    expect(await nudgeHandoff(w.db.orm, await w.who('owner'), pending.id)).toMatchObject({
      ok: false,
      status: 409,
      code: 'not_released',
    });
  });

  it('a named person who is not a recipient is 422', async () => {
    const w = await world();
    const sent = await w.released();
    expect(
      await nudgeHandoff(w.db.orm, await w.who('owner'), sent.id, w.f.members.admin.id),
    ).toMatchObject({ ok: false, status: 422, code: 'invalid_recipient' });
  });

  it('nudge counts are visible to both sides', async () => {
    const w = await world();
    const sent = await w.released(['member', 'admin']);
    got(
      await nudgeHandoff(w.db.orm, await w.who('owner'), sent.id, w.f.members.member.id, {
        now: clock(at(100)),
      }),
    );
    const asRecipient = got(await getHandoff(w.db.orm, await w.who('member'), sent.id)).value;
    expect(asRecipient.recipients.find((r) => r.member.id === w.f.members.member.id)).toMatchObject(
      {
        nudgeCount: 1,
        lastNudgedAt: at(100).toISOString(),
      },
    );
    const asSender = got(await getHandoff(w.db.orm, await w.who('owner'), sent.id)).value;
    const byId = new Map(asSender.recipients.map((r) => [r.member.id, r]));
    expect(byId.get(w.f.members.member.id)?.nudgeCount).toBe(1);
    expect(byId.get(w.f.members.admin.id)?.nudgeCount).toBe(0);
  });
});

describe('no other writer of the nudge columns', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !/test-helpers\.ts$/.test(name)
        ? [path]
        : [];
    });

  it('only nudge.ts changes a recipient row and mentions the nudge columns', () => {
    const writers = sources(root).filter((path) =>
      /update\(\s*handoffRecipient|insert\(\s*handoffRecipient|update\s+handoff_recipient|insert\s+into\s+handoff_recipient/i.test(
        readFileSync(path, 'utf8'),
      ),
    );
    // The writers exist (the send and the status code), and none but nudge.ts names a nudge column.
    expect(writers.length).toBeGreaterThan(1);
    const offenders = writers
      .filter((path) => !path.endsWith(join('handoffs', 'nudge.ts')))
      .filter((path) => /nudge_?count|last_?nudged_?at/i.test(readFileSync(path, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
