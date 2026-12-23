import { randomBytes } from 'node:crypto';
import {
  attachment,
  handoff,
  handoffAttachment,
  idempotencyKey,
  invite,
  inviteTeam,
  loginToken,
  mcpCall,
  mcpGrant,
  memberToken,
  oauthCode,
  session,
} from '@torch/shared/db/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Orm } from '../db.ts';
import { createFakeStorage } from '../files/fake-storage.ts';
import { stagingKeyOf } from '../files/keys.ts';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
  withTempDatabase,
} from '../test/fixtures.ts';
import { cleanupExpiredRows, cleanupMcpAccess, startCleanupSchedule } from './cleanup.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[db/cleanup.test] SKIPPED the cleanup integration tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date('2026-11-14T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);
const hash = () => randomBytes(32).toString('hex');
const unique = () => randomBytes(4).toString('hex');

/** Login tokens, one per label: the label says which side of the one-day threshold the row is on. */
async function insertLoginTokens(orm: Orm, f: WorkspaceFixture) {
  const base = {
    workspaceId: f.workspaceId,
    memberId: f.members.owner.id,
    createdAt: ago(3 * DAY),
  };
  const rows = {
    expiredLongAgo: { expiresAt: ago(DAY + MINUTE) },
    usedAndExpiredLongAgo: { expiresAt: ago(2 * DAY), usedAt: ago(2 * DAY) },
    expiredRecently: { expiresAt: ago(DAY - MINUTE) },
    expiredAMomentAgo: { expiresAt: ago(MINUTE) },
    stillValid: { expiresAt: later(10 * MINUTE) },
    usedButNotExpired: { expiresAt: later(MINUTE), usedAt: ago(MINUTE) },
  };
  const ids: Record<string, string> = {};
  for (const [label, extra] of Object.entries(rows)) {
    const [row] = await orm
      .insert(loginToken)
      .values({ ...base, tokenHash: hash(), ...extra })
      .returning({ id: loginToken.id });
    ids[label] = (row as { id: string }).id;
  }
  return ids;
}

async function insertSessions(orm: Orm, f: WorkspaceFixture) {
  const base = {
    workspaceId: f.workspaceId,
    memberId: f.members.member.id,
    createdAt: ago(60 * DAY),
  };
  const rows = {
    expiredLongAgo: { expiresAt: ago(7 * DAY + MINUTE) },
    expiredRecently: { expiresAt: ago(7 * DAY - MINUTE) },
    revokedLongAgo: { expiresAt: later(20 * DAY), revokedAt: ago(7 * DAY + MINUTE) },
    revokedRecently: { expiresAt: later(20 * DAY), revokedAt: ago(7 * DAY - MINUTE) },
    revokedAndExpiredLongAgo: { expiresAt: ago(30 * DAY), revokedAt: ago(40 * DAY) },
    live: { expiresAt: later(20 * DAY) },
  };
  const ids: Record<string, string> = {};
  for (const [label, extra] of Object.entries(rows)) {
    const [row] = await orm
      .insert(session)
      .values({ ...base, tokenHash: hash(), lastSeenAt: ago(DAY), ...extra })
      .returning({ id: session.id });
    ids[label] = (row as { id: string }).id;
  }
  return ids;
}

async function insertInvites(orm: Orm, f: WorkspaceFixture) {
  const base = {
    workspaceId: f.workspaceId,
    role: 'member' as const,
    invitedBy: f.members.owner.id,
    createdAt: ago(90 * DAY),
  };
  const rows = {
    expiredLongAgo: { expiresAt: ago(30 * DAY + MINUTE) },
    expiredRecently: { expiresAt: ago(30 * DAY - MINUTE) },
    revokedLongAgo: { expiresAt: later(5 * DAY), revokedAt: ago(30 * DAY + MINUTE) },
    revokedRecently: { expiresAt: later(5 * DAY), revokedAt: ago(30 * DAY - MINUTE) },
    pending: { expiresAt: later(5 * DAY) },
    // Accepted long ago and expired long ago: kept for the audit trail whatever its age.
    acceptedLongAgo: {
      expiresAt: ago(80 * DAY),
      acceptedAt: ago(85 * DAY),
      acceptedMemberId: f.members.guest.id,
    },
  };
  const ids: Record<string, string> = {};
  for (const [label, extra] of Object.entries(rows)) {
    const [row] = await orm
      .insert(invite)
      .values({ ...base, email: `invitee-${unique()}@example.test`, tokenHash: hash(), ...extra })
      .returning({ id: invite.id });
    const id = (row as { id: string }).id;
    ids[label] = id;
    // Every invite names a team, to show the rows of a deleted invite go with it.
    await orm
      .insert(inviteTeam)
      .values({ workspaceId: f.workspaceId, inviteId: id, teamId: f.teams.eng.id });
  }
  return ids;
}

const idsOf = async (orm: Orm, table: typeof loginToken | typeof session | typeof invite) =>
  new Set((await orm.select({ id: table.id }).from(table)).map((row) => row.id));

const survivors = (ids: Record<string, string>, present: Set<string>) =>
  Object.entries(ids)
    .filter(([, id]) => present.has(id))
    .map(([label]) => label)
    .sort();

describe.skipIf(!databaseUrl)('cleanupExpiredRows', () => {
  it('deletes login tokens expired over a day ago and keeps the rest', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const ids = await insertLoginTokens(db.orm, f);

      const result = await cleanupExpiredRows(db.orm, NOW);

      expect(result.loginTokens).toBe(2);
      expect(survivors(ids, await idsOf(db.orm, loginToken))).toEqual([
        'expiredAMomentAgo',
        'expiredRecently',
        'stillValid',
        'usedButNotExpired',
      ]);
    });
  });

  it('deletes sessions expired or revoked over 7 days ago and keeps the rest', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const ids = await insertSessions(db.orm, f);

      const result = await cleanupExpiredRows(db.orm, NOW);

      expect(result.sessions).toBe(3);
      expect(survivors(ids, await idsOf(db.orm, session))).toEqual([
        'expiredRecently',
        'live',
        'revokedRecently',
      ]);
    });
  });

  it('deletes unaccepted invites expired or revoked over 30 days ago, with their teams; accepted ones stay', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const ids = await insertInvites(db.orm, f);

      const result = await cleanupExpiredRows(db.orm, NOW);

      expect(result.invites).toBe(2);
      expect(survivors(ids, await idsOf(db.orm, invite))).toEqual([
        'acceptedLongAgo',
        'expiredRecently',
        'pending',
        'revokedRecently',
      ]);
      const teamRows = await db.orm.select({ inviteId: inviteTeam.inviteId }).from(inviteTeam);
      expect(teamRows.map((row) => row.inviteId).sort()).toEqual(
        ['acceptedLongAgo', 'expiredRecently', 'pending', 'revokedRecently']
          .map((label) => ids[label] as string)
          .sort(),
      );
    });
  });

  it('a second run deletes nothing, and rows of every workspace are covered', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);
      await insertLoginTokens(db.orm, a);
      await insertLoginTokens(db.orm, b);
      await insertSessions(db.orm, a);
      await insertSessions(db.orm, b);
      await insertInvites(db.orm, a);
      await insertInvites(db.orm, b);

      const first = await cleanupExpiredRows(db.orm, NOW);
      const second = await cleanupExpiredRows(db.orm, NOW);

      expect(first).toEqual({
        loginTokens: 4,
        sessions: 6,
        invites: 4,
        idempotencyKeys: 0,
        pendingAttachments: 0,
        pendingHandoffFiles: 0,
        events: 0,
        mcpAccess: { codes: 0, calls: 0, tokens: 0, grants: 0 },
      });
      expect(second).toEqual({
        loginTokens: 0,
        sessions: 0,
        invites: 0,
        idempotencyKeys: 0,
        pendingAttachments: 0,
        pendingHandoffFiles: 0,
        events: 0,
        mcpAccess: { codes: 0, calls: 0, tokens: 0, grants: 0 },
      });
    });
  });

  it('is relative to the clock it is given: a week later, more rows qualify', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      await insertSessions(db.orm, f);
      await cleanupExpiredRows(db.orm, NOW);

      const later_ = await cleanupExpiredRows(db.orm, new Date(NOW.getTime() + 8 * DAY));

      // expiredRecently and revokedRecently are now over 7 days old; `live` (20 days left) stays.
      expect(later_.sessions).toBe(2);
      expect(await db.orm.select().from(session)).toHaveLength(1);
    });
  });

  it('on an empty database it deletes nothing and does not fail', async () => {
    await withTempDatabase(async (db) => {
      expect(await cleanupExpiredRows(db.orm, NOW)).toEqual({
        loginTokens: 0,
        sessions: 0,
        invites: 0,
        idempotencyKeys: 0,
        pendingAttachments: 0,
        pendingHandoffFiles: 0,
        events: 0,
        mcpAccess: { codes: 0, calls: 0, tokens: 0, grants: 0 },
      });
    });
  });

  it('removes events older than 90 days and reports how many', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const put = (at: Date) =>
        db.pool.query(
          `insert into event (workspace_id, team_id, type, version, occurred_at, client, subject_type, subject_id)
           values ($1, $2, 'issue.created', 1, $3, 'system', 'issue', gen_random_uuid())`,
          [f.workspaceId, f.teams.eng.id, at],
        );
      await put(ago(91 * DAY));
      await put(ago(90 * DAY + MINUTE));
      await put(ago(89 * DAY));

      const first = await cleanupExpiredRows(db.orm, NOW);
      const second = await cleanupExpiredRows(db.orm, NOW);

      expect(first.events).toBe(2);
      expect(second.events).toBe(0);
      const left = await db.pool.query<{ seq: string }>('select seq from event');
      expect(left.rows.map((row) => row.seq)).toEqual(['3']);
    });
  });

  describe('uploads that never finished', () => {
    const HOUR = 60 * MINUTE;
    async function rowsOf(db: { orm: Orm }, f: WorkspaceFixture) {
      const issueRow = f.issues.eng[0];
      if (!issueRow) throw new Error('fixture has no ENG issue');
      const make = async (label: string, over: Partial<typeof attachment.$inferInsert>) => {
        const [row] = await db.orm
          .insert(attachment)
          .values({
            workspaceId: f.workspaceId,
            teamId: f.teams.eng.id,
            issueId: issueRow.id,
            uploaderId: f.members.member.id,
            fileName: `${label}.png`,
            contentType: 'image/png',
            sizeBytes: 10,
            storageKey: `workspaces/${f.workspaceId}/attachments/${crypto.randomUUID()}`,
            status: 'pending',
            ...over,
          })
          .returning();
        if (!row) throw new Error('attachment insert returned no row');
        return row;
      };
      return {
        stale: await make('stale', { createdAt: ago(25 * HOUR) }),
        fresh: await make('fresh', { createdAt: ago(23 * HOUR) }),
        ready: await make('ready', {
          createdAt: ago(5 * DAY),
          status: 'ready',
          readyAt: ago(5 * DAY),
        }),
        queued: await make('queued', { createdAt: new Date(0) }),
      };
    }

    it('removes pending uploads older than 24 hours and their objects, and keeps newer and ready ones', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        const storage = createFakeStorage();
        const rows = await rowsOf(db, f);
        for (const row of Object.values(rows)) {
          storage.put(row.storageKey, new Uint8Array([1]), 'image/png');
        }

        const first = await cleanupExpiredRows(db.orm, NOW, storage);
        const second = await cleanupExpiredRows(db.orm, NOW, storage);

        expect(first.pendingAttachments).toBe(2);
        expect(second.pendingAttachments).toBe(0);
        const left = await db.orm.select({ id: attachment.id }).from(attachment);
        expect(left.map((row) => row.id).sort()).toEqual([rows.fresh.id, rows.ready.id].sort());
        expect(storage.keys().sort()).toEqual(
          [rows.fresh.storageKey, rows.ready.storageKey].sort(),
        );
      });
    });

    it('removes the staged object of a stale upload together with the published key', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        const storage = createFakeStorage();
        const rows = await rowsOf(db, f);
        for (const row of [rows.stale, rows.fresh]) {
          storage.put(row.storageKey, new Uint8Array([1]), 'image/png');
          storage.put(stagingKeyOf(row.workspaceId, row.id), new Uint8Array([1]), 'image/png');
        }

        await cleanupExpiredRows(db.orm, NOW, storage);

        expect(storage.keys().sort()).toEqual(
          [rows.fresh.storageKey, stagingKeyOf(rows.fresh.workspaceId, rows.fresh.id)].sort(),
        );
      });
    });

    it('keeps the row of an object it could not remove, and tries again on the next run', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        const storage = createFakeStorage();
        const rows = await rowsOf(db, f);
        storage.put(rows.queued.storageKey, new Uint8Array([1]), 'image/png');
        storage.faults.remove = true;

        const down = await cleanupExpiredRows(db.orm, NOW, storage);
        storage.faults.remove = false;
        const up = await cleanupExpiredRows(db.orm, NOW, storage);

        expect(down.pendingAttachments).toBe(0);
        expect(storage.keys()).toEqual([]);
        expect(up.pendingAttachments).toBe(2);
        expect(await db.orm.select().from(attachment)).toHaveLength(2);
      });
    });

    it('leaves attachment rows alone when no storage is given', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        await rowsOf(db, f);

        const counts = await cleanupExpiredRows(db.orm, NOW);

        expect(counts.pendingAttachments).toBe(0);
        expect(await db.orm.select().from(attachment)).toHaveLength(4);
      });
    });
  });

  describe('unfinished handoff files', () => {
    const HOUR = 60 * MINUTE;
    async function rowsOf(db: { orm: Orm }, f: WorkspaceFixture) {
      const make = async (label: string, over: Partial<typeof handoffAttachment.$inferInsert>) => {
        const [row] = await db.orm
          .insert(handoffAttachment)
          .values({
            workspaceId: f.workspaceId,
            uploaderId: f.members.member.id,
            path: `${label}.bin`,
            pathKey: `${label}.bin`,
            sizeBytes: 10,
            storageKey: `workspaces/${f.workspaceId}/handoffs/${crypto.randomUUID()}`,
            status: 'pending',
            ...over,
          })
          .returning();
        if (!row) throw new Error('handoff file insert returned no row');
        return row;
      };
      const [h] = await db.orm
        .insert(handoff)
        .values({
          workspaceId: f.workspaceId,
          number: 1,
          senderId: f.members.member.id,
          title: 't',
          body: '',
          releaseAt: new Date(),
        })
        .returning();
      return {
        stale: await make('stale', { createdAt: ago(25 * HOUR) }),
        fresh: await make('fresh', { createdAt: ago(23 * HOUR) }),
        ready: await make('ready', {
          createdAt: ago(5 * DAY),
          status: 'ready',
          readyAt: ago(5 * DAY),
        }),
        attached: await make('attached', {
          createdAt: ago(5 * DAY),
          status: 'ready',
          readyAt: ago(5 * DAY),
          handoffId: h?.id ?? '',
        }),
        queued: await make('queued', { createdAt: new Date(0) }),
      };
    }

    it('removes a pending handoff file after 24 h with its objects and leaves a 23 h one, a ready one and an attached one', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        const storage = createFakeStorage();
        const rows = await rowsOf(db, f);
        for (const row of Object.values(rows)) {
          storage.put(row.storageKey, new Uint8Array([1]), 'application/octet-stream');
          storage.put(
            stagingKeyOf(row.workspaceId, row.id),
            new Uint8Array([1]),
            'application/octet-stream',
          );
        }

        const first = await cleanupExpiredRows(db.orm, NOW, storage);
        const second = await cleanupExpiredRows(db.orm, NOW, storage);

        expect(first.pendingHandoffFiles).toBe(2);
        expect(first.pendingAttachments).toBe(0);
        expect(second.pendingHandoffFiles).toBe(0);
        const left = await db.orm.select({ id: handoffAttachment.id }).from(handoffAttachment);
        expect(left.map((row) => row.id).sort()).toEqual(
          [rows.fresh.id, rows.ready.id, rows.attached.id].sort(),
        );
        // Both keys of the removed rows are gone, and nothing of the kept ones was touched.
        const kept = [rows.fresh, rows.ready, rows.attached].flatMap((row) => [
          row.storageKey,
          stagingKeyOf(row.workspaceId, row.id),
        ]);
        expect(storage.keys().sort()).toEqual(kept.sort());
      });
    });

    it('keeps the row of an object it could not remove, and tries again on the next run', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        const storage = createFakeStorage();
        const rows = await rowsOf(db, f);
        storage.put(rows.queued.storageKey, new Uint8Array([1]), 'application/octet-stream');
        storage.faults.remove = true;

        const down = await cleanupExpiredRows(db.orm, NOW, storage);
        storage.faults.remove = false;
        const up = await cleanupExpiredRows(db.orm, NOW, storage);

        expect(down.pendingHandoffFiles).toBe(0);
        expect(up.pendingHandoffFiles).toBe(2);
        expect(storage.keys()).toEqual([]);
      });
    });

    it('leaves handoff file rows alone when no storage is given', async () => {
      await withTempDatabase(async (db) => {
        const f = await createWorkspaceFixture(db.orm);
        await rowsOf(db, f);
        const counts = await cleanupExpiredRows(db.orm, NOW);
        expect(counts.pendingHandoffFiles).toBe(0);
        expect(await db.orm.select().from(handoffAttachment)).toHaveLength(5);
      });
    });
  });

  it('deletes idempotency keys older than 24 hours and keeps the newer ones', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const HOUR = 60 * MINUTE;
      const rows = {
        old: 25 * HOUR,
        justOver: 24 * HOUR + MINUTE,
        recent: 23 * HOUR,
        fresh: MINUTE,
      };
      for (const [key, age] of Object.entries(rows)) {
        await db.orm.insert(idempotencyKey).values({
          workspaceId: f.workspaceId,
          actorId: f.members.owner.id,
          key,
          requestHash: hash(),
          status: 201,
          response: {},
          createdAt: ago(age),
        });
      }

      const first = await cleanupExpiredRows(db.orm, NOW);
      const second = await cleanupExpiredRows(db.orm, NOW);

      expect(first.idempotencyKeys).toBe(2);
      expect(second.idempotencyKeys).toBe(0);
      const left = await db.orm.select({ key: idempotencyKey.key }).from(idempotencyKey);
      expect(left.map((row) => row.key).sort()).toEqual(['fresh', 'recent']);
    });
  });
});

describe.skipIf(!databaseUrl)('startCleanupSchedule', () => {
  it('runs at once and then every 6 hours, logging counts only', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const tokens = await insertLoginTokens(db.orm, f);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const logged: string[] = [];

      const stop = startCleanupSchedule(db.orm, {
        now: () => NOW,
        log: (line) => logged.push(line),
      });
      await vi.waitFor(() => expect(logged).toHaveLength(1));
      expect(survivors(tokens, await idsOf(db.orm, loginToken))).not.toContain('expiredLongAgo');
      await db.orm.insert(loginToken).values({
        workspaceId: f.workspaceId,
        memberId: f.members.owner.id,
        tokenHash: hash(),
        createdAt: ago(5 * DAY),
        expiresAt: ago(4 * DAY),
      });
      vi.advanceTimersByTime(6 * 60 * MINUTE - 1);
      expect(logged).toHaveLength(1);
      vi.advanceTimersByTime(1);
      await vi.waitFor(() => expect(logged).toHaveLength(2));
      stop();

      expect(logged[0]).toMatch(/login tokens: 2, sessions: 0, invites: 0/);
      expect(logged[1]).toMatch(/login tokens: 1, sessions: 0, invites: 0/);
      for (const line of logged) expect(line).not.toMatch(/[0-9a-f]{32}|@/);
    });
  });

  it('a failing run is logged by name only and the schedule keeps going', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const failing = {
      delete: () => {
        throw Object.assign(new Error('relation "login_token" does not exist: select secret'), {
          code: '42P01',
        });
      },
    } as unknown as Orm;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const stop = startCleanupSchedule(failing, { now: () => NOW, log: () => {} });
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(6 * 60 * MINUTE);
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(2));
    stop();

    const output = errors.mock.calls.flat().join(' ');
    expect(output).toContain('42P01');
    expect(output).not.toContain('secret');
    expect(output).not.toContain('login_token');
  });

  it('the schedule does not keep the process alive', () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const idle = {
      delete: () => ({ where: () => Promise.resolve({ rowCount: 0 }) }),
    } as unknown as Orm;

    const stop = startCleanupSchedule(idle, { now: () => NOW, log: () => {} });

    const handle = interval.mock.results[0]?.value as NodeJS.Timeout;
    expect(handle.hasRef()).toBe(false);
    stop();
  });
});

describe.skipIf(!databaseUrl)('cleanup of connected-client rows', () => {
  const HOUR = 60 * MINUTE;

  /** One row of each kind, with the times given; every row is the member's of the fixture. */
  async function fixture(db: { orm: Orm }) {
    const f = await createWorkspaceFixture(db.orm);
    const base = { workspaceId: f.workspaceId, memberId: f.members.member.id };
    const grant = async (over: Partial<typeof mcpGrant.$inferInsert> = {}) => {
      const [row] = await db.orm
        .insert(mcpGrant)
        .values({
          ...base,
          clientId: `https://${unique()}.client.example.test/m.json`,
          clientKind: 'cimd',
          clientName: 'Example client',
          redirectHost: 'client.example.test',
          scopes: ['read'],
          createdAt: ago(400 * DAY),
          expiresAt: later(100 * DAY),
          ...over,
        })
        .returning({ id: mcpGrant.id });
      return (row as { id: string }).id;
    };
    const token = async (over: Partial<typeof memberToken.$inferInsert> = {}) => {
      const [row] = await db.orm
        .insert(memberToken)
        .values({
          ...base,
          kind: 'personal',
          name: 'Laptop',
          prefix: 'trchp_AbCdE',
          tokenHash: hash(),
          scopes: ['read'],
          createdAt: ago(400 * DAY),
          expiresAt: later(100 * DAY),
          ...over,
        })
        .returning({ id: memberToken.id });
      return (row as { id: string }).id;
    };
    const code = async (expiresAt: Date) => {
      const codeHash = hash();
      await db.orm.insert(oauthCode).values({
        codeHash,
        ...base,
        clientId: 'https://client.example.test/m.json',
        clientKind: 'cimd',
        clientName: 'Example client',
        redirectUri: 'https://client.example.test/callback',
        codeChallenge: 'c'.repeat(43),
        scopes: ['read'],
        resource: 'https://torch.example.test/mcp',
        createdAt: ago(3 * DAY),
        expiresAt,
      });
      return codeHash;
    };
    const call = async (createdAt: Date) => {
      const [row] = await db.orm
        .insert(mcpCall)
        .values({
          ...base,
          tokenId: crypto.randomUUID(),
          clientName: 'Example client',
          tool: 'issue_get',
          outcome: 'ok',
          durationMs: 4,
          createdAt,
        })
        .returning({ id: mcpCall.id });
      return (row as { id: string }).id;
    };
    const left = async () => ({
      codes: (await db.orm.select({ id: oauthCode.codeHash }).from(oauthCode)).map((r) => r.id),
      calls: (await db.orm.select({ id: mcpCall.id }).from(mcpCall)).map((r) => r.id),
      tokens: (await db.orm.select({ id: memberToken.id }).from(memberToken)).map((r) => r.id),
      grants: (await db.orm.select({ id: mcpGrant.id }).from(mcpGrant)).map((r) => r.id),
    });
    return { f, grant, token, code, call, left };
  }

  it('authorization codes go an hour after they expired (59 minutes: kept, 61: removed)', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      const kept = await x.code(ago(59 * MINUTE));
      const live = await x.code(later(MINUTE));
      const removed = await x.code(ago(61 * MINUTE));

      const counts = await cleanupMcpAccess(db.orm, NOW);

      expect(counts).toEqual({ codes: 1, calls: 0, tokens: 0, grants: 0 });
      expect((await x.left()).codes.sort()).toEqual([kept, live].sort());
      expect((await x.left()).codes).not.toContain(removed);
    });
  });

  it('call rows go after 90 days (89 days: kept, 91: removed)', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      const recent = await x.call(ago(89 * DAY));
      const old = await x.call(ago(91 * DAY));

      const counts = await cleanupMcpAccess(db.orm, NOW);

      expect(counts).toEqual({ codes: 0, calls: 1, tokens: 0, grants: 0 });
      expect((await x.left()).calls).toEqual([recent]);
      expect((await x.left()).calls).not.toContain(old);
    });
  });

  it('access tokens go a day after they expired (23 hours 59 minutes: kept, 24 hours 1 minute: removed)', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      const grant = await x.grant();
      const oauth = (expiresAt: Date) =>
        x.token({
          kind: 'oauth',
          name: null,
          grantId: grant,
          prefix: 'trcha_AbCdE',
          createdAt: ago(3 * DAY),
          expiresAt,
        });
      const recent = await oauth(ago(DAY - MINUTE));
      const old = await oauth(ago(DAY + MINUTE));
      const live = await oauth(later(HOUR));

      const counts = await cleanupMcpAccess(db.orm, NOW);

      expect(counts).toEqual({ codes: 0, calls: 0, tokens: 1, grants: 0 });
      expect((await x.left()).tokens.sort()).toEqual([recent, live].sort());
      expect((await x.left()).tokens).not.toContain(old);
      expect((await x.left()).grants).toEqual([grant]);
    });
  });

  it('personal tokens go 90 days after they were revoked or expired (89 days: kept, 91: removed)', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      const revoked89 = await x.token({ revokedAt: ago(89 * DAY), expiresAt: later(100 * DAY) });
      const revoked91 = await x.token({ revokedAt: ago(91 * DAY), expiresAt: later(100 * DAY) });
      const expired89 = await x.token({ expiresAt: ago(89 * DAY) });
      const expired91 = await x.token({ expiresAt: ago(91 * DAY) });
      // Revoked a long time after it expired, or expired a long time after it was revoked: the earlier end counts.
      const expiredThenRevoked = await x.token({
        expiresAt: ago(95 * DAY),
        revokedAt: ago(10 * DAY),
      });
      const revokedThenExpired = await x.token({
        revokedAt: ago(5 * DAY),
        expiresAt: ago(1 * DAY),
      });

      const counts = await cleanupMcpAccess(db.orm, NOW);

      expect(counts).toEqual({ codes: 0, calls: 0, tokens: 3, grants: 0 });
      expect((await x.left()).tokens.sort()).toEqual(
        [revoked89, expired89, revokedThenExpired].sort(),
      );
      for (const gone of [revoked91, expired91, expiredThenRevoked]) {
        expect((await x.left()).tokens).not.toContain(gone);
      }
    });
  });

  it('grants go 90 days after they were revoked or expired, with their tokens and codes', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      const revoked89 = await x.grant({ revokedAt: ago(89 * DAY) });
      const revoked91 = await x.grant({ revokedAt: ago(91 * DAY) });
      const expired89 = await x.grant({ expiresAt: ago(89 * DAY), createdAt: ago(500 * DAY) });
      const expired91 = await x.grant({ expiresAt: ago(91 * DAY), createdAt: ago(500 * DAY) });
      // An access token of a removed grant goes with it, though it is not counted as a token of its own.
      const child = await x.token({
        kind: 'oauth',
        name: null,
        grantId: revoked91,
        prefix: 'trcha_AbCdE',
        createdAt: ago(400 * DAY),
        expiresAt: later(1 * DAY),
      });

      const counts = await cleanupMcpAccess(db.orm, NOW);

      expect(counts).toMatchObject({ grants: 2, tokens: 0 });
      expect((await x.left()).grants.sort()).toEqual([revoked89, expired89].sort());
      expect((await x.left()).grants).not.toContain(expired91);
      expect((await x.left()).tokens).not.toContain(child);
    });
  });

  it('a live token and a live grant are never removed, whatever else goes', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      const liveGrant = await x.grant();
      const liveToken = await x.token();
      const liveAccess = await x.token({
        kind: 'oauth',
        name: null,
        grantId: liveGrant,
        prefix: 'trcha_AbCdE',
        createdAt: ago(10 * MINUTE),
        expiresAt: later(50 * MINUTE),
      });
      const liveCode = await x.code(later(30_000));
      const liveCall = await x.call(ago(MINUTE));
      // And the ones that should go, to show the run did something.
      await x.token({ expiresAt: ago(200 * DAY) });
      await x.grant({ revokedAt: ago(200 * DAY) });
      await x.code(ago(DAY));
      await x.call(ago(200 * DAY));

      const counts = await cleanupMcpAccess(db.orm, NOW);

      expect(counts).toEqual({ codes: 1, calls: 1, tokens: 1, grants: 1 });
      const left = await x.left();
      expect(left.grants).toEqual([liveGrant]);
      expect(left.tokens.sort()).toEqual([liveToken, liveAccess].sort());
      expect(left.codes).toEqual([liveCode]);
      expect(left.calls).toEqual([liveCall]);
    });
  });

  it('running again at the same time deletes nothing, and the 6-hour run reports the counts', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      await x.token({ expiresAt: ago(200 * DAY) });
      await x.call(ago(200 * DAY));

      const first = await cleanupExpiredRows(db.orm, NOW);
      const second = await cleanupExpiredRows(db.orm, NOW);

      expect(first.mcpAccess).toEqual({ codes: 0, calls: 1, tokens: 1, grants: 0 });
      expect(second.mcpAccess).toEqual({ codes: 0, calls: 0, tokens: 0, grants: 0 });
    });
  });

  it('the schedule logs the four counts and nothing else about these rows', async () => {
    await withTempDatabase(async (db) => {
      const x = await fixture(db);
      await x.token({ name: 'Private laptop name', expiresAt: ago(200 * DAY) });
      const lines: string[] = [];

      const stop = startCleanupSchedule(db.orm, {
        now: () => NOW,
        log: (line) => lines.push(line),
      });
      await vi.waitFor(() => expect(lines).toHaveLength(1));
      stop();

      expect(lines[0]).toContain('mcp codes: 0, calls: 0, tokens: 1, grants: 0');
      expect(lines[0]).not.toContain('Private laptop name');
      expect(lines[0]).not.toContain('trch');
    });
  });
});
