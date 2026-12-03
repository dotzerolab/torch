import { idempotencyKey } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { IssueRefusal } from '../issues/errors.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { canonicalJson, claimIdempotency, requestHashOf, storeIdempotent } from './idempotency.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mutations/idempotency.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('claimIdempotency and storeIdempotent', () => {
  const getDb = useSharedDatabase();
  const setup = async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f, actor: await actorOf(db, f, 'member'), other: await actorOf(db, f, 'admin') };
  };

  it('claims a new key, then replays the stored answer for the same request', async () => {
    const { db, actor } = await setup();

    const first = await db.orm.transaction(async (tx) => {
      const claim = await claimIdempotency(tx, actor, 'key-1', 'hash-a');
      await storeIdempotent(tx, actor, 'key-1', 201, { commentId: 'c1', txid: 7 });
      return claim;
    });
    const second = await db.orm.transaction((tx) => claimIdempotency(tx, actor, 'key-1', 'hash-a'));

    expect(first).toEqual({ claimed: true });
    expect(second).toEqual({ replay: { status: 201, response: { commentId: 'c1', txid: 7 } } });
  });

  it('the same key with another request hash is 422 idempotency_key_reused', async () => {
    const { db, actor } = await setup();
    await db.orm.transaction(async (tx) => {
      await claimIdempotency(tx, actor, 'key-2', 'hash-a');
      await storeIdempotent(tx, actor, 'key-2', 201, {});
    });

    const attempt = db.orm.transaction((tx) => claimIdempotency(tx, actor, 'key-2', 'hash-b'));

    await expect(attempt).rejects.toBeInstanceOf(IssueRefusal);
    await expect(attempt).rejects.toMatchObject({
      error: { code: 'idempotency_key_reused', status: 422 },
    });
  });

  it('a key belongs to one person: another member can use the same text', async () => {
    const { db, actor, other } = await setup();
    await db.orm.transaction(async (tx) => {
      await claimIdempotency(tx, actor, 'shared-text', 'hash-a');
      await storeIdempotent(tx, actor, 'shared-text', 201, {});
    });

    const claim = await db.orm.transaction((tx) =>
      claimIdempotency(tx, other, 'shared-text', 'hash-b'),
    );

    expect(claim).toEqual({ claimed: true });
  });

  it('a rolled-back claim leaves the key free', async () => {
    const { db, actor } = await setup();

    await expect(
      db.orm.transaction(async (tx) => {
        await claimIdempotency(tx, actor, 'key-3', 'hash-a');
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');

    const rows = await db.orm
      .select()
      .from(idempotencyKey)
      .where(eq(idempotencyKey.workspaceId, actor.workspaceId));
    expect(rows.filter((row) => row.key === 'key-3')).toHaveLength(0);
    await expect(
      db.orm.transaction((tx) => claimIdempotency(tx, actor, 'key-3', 'hash-b')),
    ).resolves.toEqual({ claimed: true });
  });

  it('a second claim of the same key waits for the first and then replays it', async () => {
    const { db, actor } = await setup();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = db.orm.transaction(async (tx) => {
      await claimIdempotency(tx, actor, 'key-4', 'hash-a');
      await gate;
      await storeIdempotent(tx, actor, 'key-4', 201, { commentId: 'c9', txid: 1 });
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = db.orm.transaction((tx) => claimIdempotency(tx, actor, 'key-4', 'hash-a'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    release?.();

    await first;
    await expect(second).resolves.toEqual({
      replay: { status: 201, response: { commentId: 'c9', txid: 1 } },
    });
  });
});

// A write queued on a device before a deploy is replayed after it with the same key: the hash it is compared with must not
// change when the code does. These values were produced by the code that stored the keys.
describe('requestHashOf', () => {
  it('keeps the hash of a request that was stored before', () => {
    expect(
      requestHashOf({ operation: 'issue.update', issueId: 'x', body: { b: 1, a: [2, undefined] } }),
    ).toBe('c9f85fdcf215dd515a8d2fd9c409a4ad5869bd63c88e25d1d53c1f809ae8bd30');
    expect(
      requestHashOf({
        operation: 'issue.create',
        body: { title: 'Té "x"', nested: { z: null, a: [1, { d: 4, c: 3 }] } },
      }),
    ).toBe('039329c6d8fca4d8de53ba3219f9854e002424dfc33ee8ced1562eec50977426');
  });

  it('does not depend on the order of the keys, at any depth, and ignores what is undefined', () => {
    expect(requestHashOf({ a: { c: 1, b: [{ y: 1, x: 2 }] }, d: undefined })).toBe(
      requestHashOf({ a: { b: [{ x: 2, y: 1 }], c: 1 } }),
    );
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
});
