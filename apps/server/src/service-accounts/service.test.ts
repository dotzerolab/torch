import { createHash } from 'node:crypto';
import { auditLog, member, serviceToken, team, teamMember } from '@torch/shared/db/schema';
import { slugifyHandle } from '@torch/shared/mutations/admin';
import type { Actor } from '@torch/shared/permissions';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { updateOwnProfile } from '../members/service.ts';
import { addTeamMember, removeTeamMember, updateTeam } from '../teams/service.ts';
import { actorOf, auditRows, refusal, successOf } from '../test/admin-helpers.ts';
import { addMember, createWorkspaceFixture, withTempDatabase } from '../test/fixtures.ts';
import { isWellFormedServiceToken } from '../v1/token-format.ts';
import {
  createServiceAccount,
  createServiceToken,
  deactivateServiceAccount,
  listServiceAccounts,
  revokeServiceToken,
  setServiceAccountTeams,
} from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[service-accounts/service.test] SKIPPED the service account tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const UNKNOWN_UUID = '99999999-9999-4999-8999-999999999999';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The fixture workspace plus a second public team ("DSN"); the admin sees ENG and DSN, not the private OPS. */
async function setup(db: Db) {
  const f = await createWorkspaceFixture(db.orm);
  const [design] = await db.orm
    .insert(team)
    .values({ workspaceId: f.workspaceId, key: 'DSN', name: 'Design' })
    .returning();
  if (!design) throw new Error('team insert returned no row');
  const owner = await actorOf(db, f.workspaceId, f.members.owner.id);
  const admin = await actorOf(db, f.workspaceId, f.members.admin.id);
  const plain = await actorOf(db, f.workspaceId, f.members.member.id);
  const guest = await actorOf(db, f.workspaceId, f.members.guest.id);
  return { f, design, owner, admin, plain, guest };
}

async function makeAccount(
  db: Db,
  actor: Actor,
  teamIds: string[],
  name = 'Support importer',
): Promise<string> {
  return successOf(await createServiceAccount(db.orm, actor, { name, teamIds })).account.id;
}

const teamIdsOf = async (db: Db, accountId: string) =>
  (await db.orm.select().from(teamMember).where(eq(teamMember.memberId, accountId)))
    .map((row) => row.teamId)
    .sort();

describe.skipIf(!databaseUrl)('createServiceAccount', () => {
  it('an admin makes an account with two teams and gets no secret', async () => {
    await withTempDatabase(async (db) => {
      const { f, design, admin } = await setup(db);

      const result = await createServiceAccount(db.orm, admin, {
        name: ' Support importer ',
        teamIds: [f.teams.eng.id, design.id],
      });

      const { account } = successOf(result);
      expect(Object.keys(successOf(result)).sort()).toEqual(['account']);
      expect(account).toMatchObject({
        name: 'Support importer',
        deactivatedAt: null,
        tokens: [],
      });
      expect(account.handle).toMatch(/^svc-[0-9a-f]{8}$/);
      expect([...account.teamIds].sort()).toEqual([f.teams.eng.id, design.id].sort());
      const [stored] = await db.orm.select().from(member).where(eq(member.id, account.id));
      expect(stored).toMatchObject({
        kind: 'service',
        role: 'guest',
        workspaceId: f.workspaceId,
        handle: account.handle,
        email: `${account.id}@service.invalid`,
        deactivatedAt: null,
      });
      expect(await teamIdsOf(db, account.id)).toEqual([f.teams.eng.id, design.id].sort());
      expect(await db.orm.select().from(serviceToken)).toEqual([]);
    });
  });

  it('a member or a guest is 403 on every function', async () => {
    await withTempDatabase(async (db) => {
      const { f, owner, plain, guest } = await setup(db);
      const accountId = await makeAccount(db, owner, [f.teams.eng.id]);
      const token = successOf(
        await createServiceToken(db.orm, owner, accountId, { name: 'first' }),
      ).token;

      for (const actor of [plain, guest]) {
        expect(
          await createServiceAccount(db.orm, actor, { name: 'x', teamIds: [f.teams.eng.id] }),
        ).toEqual(refusal('forbidden', 403));
        expect(await setServiceAccountTeams(db.orm, actor, accountId, [f.teams.eng.id])).toEqual(
          refusal('forbidden', 403),
        );
        expect(await createServiceToken(db.orm, actor, accountId, { name: 'x' })).toEqual(
          refusal('forbidden', 403),
        );
        expect(await revokeServiceToken(db.orm, actor, accountId, token.id)).toEqual(
          refusal('forbidden', 403),
        );
        expect(await deactivateServiceAccount(db.orm, actor, accountId)).toEqual(
          refusal('forbidden', 403),
        );
        expect(await listServiceAccounts(db.orm, actor)).toEqual(refusal('forbidden', 403));
      }
      // Nothing changed, and only the owner's own two calls were audited.
      expect(await auditRows(db, f.workspaceId)).toHaveLength(2);
    });
  });

  it('a team the admin cannot see is not found, and so is an unknown or foreign one; a malformed list is invalid_input', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const other = await createWorkspaceFixture(db.orm);

      for (const teamIds of [
        [f.teams.ops.id], // private, the admin is not in it
        [f.teams.eng.id, f.teams.ops.id],
        [UNKNOWN_UUID],
        [other.teams.eng.id], // a team of another workspace
      ]) {
        // The same answer for a team that is private, one that does not exist and one of another workspace.
        expect(await createServiceAccount(db.orm, admin, { name: 'x', teamIds })).toEqual(
          refusal('not_found', 404),
        );
      }
      for (const teamIds of [['not-a-uuid'], [], [f.teams.eng.id, f.teams.eng.id]]) {
        expect(await createServiceAccount(db.orm, admin, { name: 'x', teamIds })).toEqual(
          refusal('invalid_input', 400),
        );
      }
      expect(await db.orm.select().from(member).where(eq(member.kind, 'service'))).toEqual([]);
      expect(await auditRows(db, f.workspaceId)).toEqual([]);
    });
  });

  it('an owner in a private team may list it; the name is 1 to 80 characters; at most 10 teams', async () => {
    await withTempDatabase(async (db) => {
      const { f, owner } = await setup(db);

      successOf(
        await createServiceAccount(db.orm, owner, { name: 'x', teamIds: [f.teams.ops.id] }),
      );

      for (const name of ['', '   ', 'x'.repeat(81)]) {
        expect(
          await createServiceAccount(db.orm, owner, { name, teamIds: [f.teams.eng.id] }),
        ).toEqual(refusal('invalid_input', 400));
      }
      const many = await Promise.all(
        Array.from({ length: 11 }, (_, n) =>
          db.orm
            .insert(team)
            .values({ workspaceId: f.workspaceId, key: `T${n}`, name: `Team ${n}` })
            .returning({ id: team.id }),
        ),
      );
      const ids = many.map((rows) => rows[0]?.id as string);
      expect(await createServiceAccount(db.orm, owner, { name: 'x', teamIds: ids })).toEqual(
        refusal('invalid_input', 400),
      );
      successOf(
        await createServiceAccount(db.orm, owner, { name: 'x', teamIds: ids.slice(0, 10) }),
      );
    });
  });

  it('two accounts get two different handles', async () => {
    await withTempDatabase(async (db) => {
      const { f, owner } = await setup(db);
      const a = await makeAccount(db, owner, [f.teams.eng.id]);
      const b = await makeAccount(db, owner, [f.teams.eng.id]);

      const rows = await db.orm.select().from(member).where(eq(member.kind, 'service'));

      expect(rows.map((row) => row.id).sort()).toEqual([a, b].sort());
      expect(new Set(rows.map((row) => row.handle)).size).toBe(2);
    });
  });
});

describe.skipIf(!databaseUrl)('createServiceToken', () => {
  it('returns the secret once, and the list never shows it or its hash', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);

      const created = successOf(
        await createServiceToken(db.orm, admin, accountId, { name: 'Production' }),
      );

      expect(isWellFormedServiceToken(created.secret)).toBe(true);
      expect(created.token).toMatchObject({
        name: 'Production',
        prefix: created.secret.slice(0, 11),
        rateLimitPerMinute: 300,
        lastUsedAt: null,
        revokedAt: null,
      });
      expect(Object.keys(created.token).sort()).toEqual([
        'createdAt',
        'id',
        'lastUsedAt',
        'name',
        'prefix',
        'rateLimitPerMinute',
        'revokedAt',
      ]);
      const [stored] = await db.orm.select().from(serviceToken);
      expect(stored).toMatchObject({
        id: created.token.id,
        memberId: accountId,
        workspaceId: f.workspaceId,
        createdBy: admin.memberId,
      });
      const listed = JSON.stringify(successOf(await listServiceAccounts(db.orm, admin)));
      expect(listed).toContain(created.token.id);
      expect(listed).not.toContain(created.secret);
      expect(listed).not.toContain(stored?.tokenHash);
      expect(listed.toLowerCase()).not.toContain('hash');
    });
  });

  it('the stored hash is the SHA-256 of the secret', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);

      const { secret } = successOf(
        await createServiceToken(db.orm, admin, accountId, { name: 'Production' }),
      );

      const [stored] = await db.orm.select().from(serviceToken);
      expect(stored?.tokenHash).toBe(sha256(secret));
      expect(stored?.tokenHash).not.toContain(secret);
    });
  });

  it('one account holds several tokens, each with its own secret and limit', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);

      const a = successOf(await createServiceToken(db.orm, admin, accountId, { name: 'old' }));
      const b = successOf(
        await createServiceToken(db.orm, admin, accountId, {
          name: 'new',
          rateLimitPerMinute: 6000,
        }),
      );

      expect(a.secret).not.toBe(b.secret);
      expect(b.token.rateLimitPerMinute).toBe(6000);
      const [account] = successOf(await listServiceAccounts(db.orm, admin));
      expect(account?.tokens.map((token) => token.name).sort()).toEqual(['new', 'old']);
    });
  });

  it('the rate limit is a whole number from 1 to 6000, the name 1 to 80 characters', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);

      for (const input of [
        { name: 'x', rateLimitPerMinute: 0 },
        { name: 'x', rateLimitPerMinute: 6001 },
        { name: 'x', rateLimitPerMinute: 1.5 },
        { name: 'x', rateLimitPerMinute: -1 },
        { name: '' },
        { name: 'x'.repeat(81) },
      ]) {
        expect(await createServiceToken(db.orm, admin, accountId, input)).toEqual(
          refusal('invalid_input', 400),
        );
      }
      for (const rateLimitPerMinute of [1, 6000]) {
        successOf(
          await createServiceToken(db.orm, admin, accountId, { name: 'x', rateLimitPerMinute }),
        );
      }
    });
  });

  it('refuses a deactivated account, and at most 20 live tokens per account, even called in parallel', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);
      const tokens = [];
      for (let n = 0; n < 19; n++) {
        tokens.push(
          successOf(await createServiceToken(db.orm, admin, accountId, { name: `t${n}` })).token,
        );
      }

      const race = await Promise.all(
        [1, 2, 3].map((n) => createServiceToken(db.orm, admin, accountId, { name: `race${n}` })),
      );

      expect(race.filter((result) => result.ok)).toHaveLength(1);
      expect(race.filter((result) => !result.ok)).toEqual([
        refusal('invalid_input', 400),
        refusal('invalid_input', 400),
      ]);
      // A revoked token no longer counts.
      successOf(await revokeServiceToken(db.orm, admin, accountId, tokens[0]?.id as string));
      successOf(await createServiceToken(db.orm, admin, accountId, { name: 'after revoke' }));

      successOf(await deactivateServiceAccount(db.orm, admin, accountId));
      expect(await createServiceToken(db.orm, admin, accountId, { name: 'late' })).toEqual(
        refusal('invalid_input', 400),
      );
    });
  });
});

describe.skipIf(!databaseUrl)('revokeServiceToken and deactivateServiceAccount', () => {
  it('revoking twice keeps the first time and writes one audit row', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);
      const { token } = successOf(
        await createServiceToken(db.orm, admin, accountId, { name: 'Production' }),
      );

      const first = successOf(await revokeServiceToken(db.orm, admin, accountId, token.id));
      const second = successOf(await revokeServiceToken(db.orm, admin, accountId, token.id));

      expect(first.token.revokedAt).not.toBeNull();
      expect(second.token.revokedAt).toBe(first.token.revokedAt);
      const [stored] = await db.orm.select().from(serviceToken);
      expect(stored?.revokedAt?.toISOString()).toBe(first.token.revokedAt);
      expect(await auditRows(db, f.workspaceId)).toHaveLength(3); // account, token, revoke (once)
    });
  });

  it('a token of another account, or an unknown id, is 404', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const a = await makeAccount(db, admin, [f.teams.eng.id], 'A');
      const b = await makeAccount(db, admin, [f.teams.eng.id], 'B');
      const { token } = successOf(await createServiceToken(db.orm, admin, a, { name: 'a' }));

      expect(await revokeServiceToken(db.orm, admin, b, token.id)).toEqual(
        refusal('not_found', 404),
      );
      expect(await revokeServiceToken(db.orm, admin, a, UNKNOWN_UUID)).toEqual(
        refusal('not_found', 404),
      );
      expect(await revokeServiceToken(db.orm, admin, a, 'nope')).toEqual(refusal('not_found', 404));
      const [stored] = await db.orm.select().from(serviceToken);
      expect(stored?.revokedAt).toBeNull();
    });
  });

  it('deactivating sets the time once, keeps the tokens in the list and audits one row', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);
      successOf(await createServiceToken(db.orm, admin, accountId, { name: 'Production' }));

      const first = successOf(await deactivateServiceAccount(db.orm, admin, accountId));
      const second = successOf(await deactivateServiceAccount(db.orm, admin, accountId));

      expect(first.account.deactivatedAt).not.toBeNull();
      expect(second.account.deactivatedAt).toBe(first.account.deactivatedAt);
      expect(first.account.tokens).toHaveLength(1);
      const [stored] = await db.orm.select().from(member).where(eq(member.id, accountId));
      expect(stored?.deactivatedAt?.toISOString()).toBe(first.account.deactivatedAt);
      expect(
        (await auditRows(db, f.workspaceId)).filter(
          (row) => row.action === 'service_account.deactivated',
        ),
      ).toHaveLength(1);
    });
  });

  it('an account of another workspace is 404 for every function, and a person is not an account', async () => {
    await withTempDatabase(async (db) => {
      const a = await setup(db);
      const b = await setup(db);
      const foreign = await makeAccount(db, b.owner, [b.f.teams.eng.id]);
      const { token } = successOf(
        await createServiceToken(db.orm, b.owner, foreign, { name: 'x' }),
      );
      const ownAudit = (await auditRows(db, a.f.workspaceId)).length;

      for (const id of [foreign, a.f.members.member.id]) {
        expect(await setServiceAccountTeams(db.orm, a.owner, id, [a.f.teams.eng.id])).toEqual(
          refusal('not_found', 404),
        );
        expect(await createServiceToken(db.orm, a.owner, id, { name: 'x' })).toEqual(
          refusal('not_found', 404),
        );
        expect(await revokeServiceToken(db.orm, a.owner, id, token.id)).toEqual(
          refusal('not_found', 404),
        );
        expect(await deactivateServiceAccount(db.orm, a.owner, id)).toEqual(
          refusal('not_found', 404),
        );
      }
      expect(successOf(await listServiceAccounts(db.orm, a.owner))).toEqual([]);
      expect(await auditRows(db, a.f.workspaceId)).toHaveLength(ownAudit);
      const [untouched] = await db.orm.select().from(serviceToken);
      expect(untouched?.revokedAt).toBeNull();
    });
  });

  it('a person cannot be deactivated or given tokens through the service account functions', async () => {
    await withTempDatabase(async (db) => {
      const { f, owner } = await setup(db);

      expect(await deactivateServiceAccount(db.orm, owner, f.members.member.id)).toEqual(
        refusal('not_found', 404),
      );
      expect(await createServiceToken(db.orm, owner, f.members.member.id, { name: 'x' })).toEqual(
        refusal('not_found', 404),
      );
      expect(await db.orm.select().from(serviceToken)).toEqual([]);
    });
  });
});

describe.skipIf(!databaseUrl)('setServiceAccountTeams', () => {
  it('adds and removes teams, and removing a team removes the team_member row', async () => {
    await withTempDatabase(async (db) => {
      const { f, design, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);

      const added = successOf(
        await setServiceAccountTeams(db.orm, admin, accountId, [f.teams.eng.id, design.id]),
      );
      expect([...added.account.teamIds].sort()).toEqual([f.teams.eng.id, design.id].sort());
      expect(await teamIdsOf(db, accountId)).toEqual([f.teams.eng.id, design.id].sort());

      const removed = successOf(
        await setServiceAccountTeams(db.orm, admin, accountId, [design.id]),
      );
      expect(removed.account.teamIds).toEqual([design.id]);
      expect(await teamIdsOf(db, accountId)).toEqual([design.id]);
      const audit = (await auditRows(db, f.workspaceId)).filter(
        (row) => row.action === 'service_account.teams_changed',
      );
      expect(audit.map((row) => row.metadata)).toEqual([
        { added: 1, removed: 0 },
        { added: 0, removed: 1 },
      ]);
    });
  });

  it('an unchanged list writes no audit row; an empty list parks the account', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);
      const accountId = await makeAccount(db, admin, [f.teams.eng.id]);
      const before = (await auditRows(db, f.workspaceId)).length;

      successOf(await setServiceAccountTeams(db.orm, admin, accountId, [f.teams.eng.id]));
      expect(await auditRows(db, f.workspaceId)).toHaveLength(before);

      const parked = successOf(await setServiceAccountTeams(db.orm, admin, accountId, []));
      expect(parked.account.teamIds).toEqual([]);
      expect(await teamIdsOf(db, accountId)).toEqual([]);
    });
  });

  it('refuses a team the actor cannot see; a private team another admin listed is neither shown nor removed', async () => {
    await withTempDatabase(async (db) => {
      const { f, design, owner, admin } = await setup(db);
      const accountId = await makeAccount(db, owner, [f.teams.eng.id, f.teams.ops.id]);

      // The admin is not in OPS: it is not listed to them, and a PUT that omits it does not remove it.
      const seen = successOf(await listServiceAccounts(db.orm, admin));
      expect(seen[0]?.teamIds).toEqual([f.teams.eng.id]);
      const changed = successOf(
        await setServiceAccountTeams(db.orm, admin, accountId, [design.id]),
      );
      expect(changed.account.teamIds).toEqual([design.id]);
      expect(await teamIdsOf(db, accountId)).toEqual([design.id, f.teams.ops.id].sort());
      // Naming it as a new team is refused, and so is an unknown one.
      const other = await makeAccount(db, owner, [f.teams.eng.id], 'Other');
      for (const teamIds of [[f.teams.ops.id], [UNKNOWN_UUID]]) {
        expect(await setServiceAccountTeams(db.orm, admin, other, teamIds)).toEqual(
          refusal('not_found', 404),
        );
      }
      expect(await setServiceAccountTeams(db.orm, admin, other, ['nope'])).toEqual(
        refusal('invalid_input', 400),
      );
      expect(await teamIdsOf(db, other)).toEqual([f.teams.eng.id]);
      // The owner sees both and can remove it.
      const ownerView = successOf(await listServiceAccounts(db.orm, owner));
      expect(ownerView.find((a) => a.id === accountId)?.teamIds.sort()).toEqual(
        [design.id, f.teams.ops.id].sort(),
      );
      successOf(await setServiceAccountTeams(db.orm, owner, accountId, [design.id]));
      expect(await teamIdsOf(db, accountId)).toEqual([design.id]);
    });
  });
});

describe.skipIf(!databaseUrl)('the audit log of service accounts', () => {
  it('every change leaves one audit row with ids only and no secret, name or email', async () => {
    await withTempDatabase(async (db) => {
      const { f, design, admin } = await setup(db);
      const name = 'Distinctive importer name';
      const accountId = await makeAccount(db, admin, [f.teams.eng.id], name);
      const created = successOf(
        await createServiceToken(db.orm, admin, accountId, { name: 'Distinctive token name' }),
      );
      successOf(await setServiceAccountTeams(db.orm, admin, accountId, [design.id]));
      successOf(await revokeServiceToken(db.orm, admin, accountId, created.token.id));
      successOf(await deactivateServiceAccount(db.orm, admin, accountId));

      const rows = await auditRows(db, f.workspaceId);

      expect(rows.map((row) => [row.action, row.targetType, row.targetId])).toEqual([
        ['service_account.created', 'service_account', accountId],
        ['service_token.created', 'service_token', created.token.id],
        ['service_account.teams_changed', 'service_account', accountId],
        ['service_token.revoked', 'service_token', created.token.id],
        ['service_account.deactivated', 'service_account', accountId],
      ]);
      for (const row of rows) expect(row.actorMemberId).toBe(admin.memberId);
      const text = JSON.stringify(rows.map((row) => row.metadata));
      for (const forbidden of [
        created.secret,
        sha256(created.secret),
        name,
        'Distinctive',
        '@service.invalid',
        'svc-',
      ]) {
        expect(text).not.toContain(forbidden);
      }
      const all = await db.orm
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.workspaceId, f.workspaceId)));
      expect(JSON.stringify(all)).not.toContain(created.secret);
    });
  });

  it('a failed call writes nothing: the account and its audit row commit together', async () => {
    await withTempDatabase(async (db) => {
      const { f, admin } = await setup(db);

      expect(
        await createServiceAccount(db.orm, admin, { name: 'x', teamIds: [f.teams.ops.id] }),
      ).toEqual(refusal('not_found', 404));

      expect(await auditRows(db, f.workspaceId)).toEqual([]);
      expect(await db.orm.select().from(member).where(eq(member.kind, 'service'))).toEqual([]);
    });
  });
});

describe.skipIf(!databaseUrl)('a service account and the people rules (review I3)', () => {
  it('a person cannot take a handle starting with svc-: the profile route, the invite accept and handleFromName', async () => {
    await withTempDatabase(async (db) => {
      const { f, plain } = await setup(db);

      expect(await updateOwnProfile(db.orm, plain, { handle: 'svc-abcd1234' })).toEqual(
        refusal('invalid_input', 400),
      );
      expect(await updateOwnProfile(db.orm, plain, { handle: 'svc-a' })).toEqual(
        refusal('invalid_input', 400),
      );
      // Not reserved: a handle that merely contains or resembles the prefix.
      successOf(await updateOwnProfile(db.orm, plain, { handle: 'svc_ok' }));
      successOf(await updateOwnProfile(db.orm, plain, { handle: 'svcs-ok' }));
      const [stored] = await db.orm.select().from(member).where(eq(member.id, f.members.member.id));
      expect(stored?.handle).toBe('svcs-ok');
      // What an invite accept derives from a name never starts with the prefix either.
      for (const name of ['Svc Bot', 'SVC-Bot', 'svc-bot', 'Svc  Bot 2', 'svc-']) {
        expect(slugifyHandle(name).startsWith('svc-'), name).toBe(false);
        expect(slugifyHandle(name)).toMatch(/^[a-z0-9][a-z0-9_-]{1,31}$/);
        expect(slugifyHandle(name).length).toBeLessThanOrEqual(28);
      }
    });
  });

  it('removing the last person from a private team that also holds a service account is refused', async () => {
    await withTempDatabase(async (db) => {
      const { f, owner } = await setup(db);
      // OPS: the owner and the member, plus the account.
      const accountId = await makeAccount(db, owner, [f.teams.ops.id]);

      successOf(await removeTeamMember(db.orm, owner, f.teams.ops.id, f.members.member.id));
      const last = await removeTeamMember(db.orm, owner, f.teams.ops.id, f.members.owner.id);

      expect(last).toEqual(refusal('private_team_needs_member', 409));
      expect(await teamIdsOf(db, f.members.owner.id)).toContain(f.teams.ops.id);
      expect(await teamIdsOf(db, accountId)).toEqual([f.teams.ops.id]);
    });
  });

  it('a team whose only member is a service account cannot be made private', async () => {
    await withTempDatabase(async (db) => {
      const { f, design, owner } = await setup(db);
      await makeAccount(db, owner, [design.id]);

      expect(await updateTeam(db.orm, owner, design.id, { private: true })).toEqual(
        refusal('private_team_needs_member', 409),
      );

      successOf(await addTeamMember(db.orm, owner, design.id, f.members.owner.id));
      successOf(await updateTeam(db.orm, owner, design.id, { private: true }));
    });
  });

  it('team member add and remove through the generic paths refuse a service account', async () => {
    await withTempDatabase(async (db) => {
      const { f, design, owner } = await setup(db);
      const accountId = await makeAccount(db, owner, [f.teams.eng.id]);

      expect(await addTeamMember(db.orm, owner, design.id, accountId)).toEqual(
        refusal('not_found', 404),
      );
      expect(await removeTeamMember(db.orm, owner, f.teams.eng.id, accountId)).toEqual(
        refusal('not_found', 404),
      );

      // Both refusals run before the write: the account's teams are what they were.
      expect(await teamIdsOf(db, accountId)).toEqual([f.teams.eng.id]);
      const person = await addMember(db.orm, f.workspaceId, 'member');
      successOf(await addTeamMember(db.orm, owner, design.id, person.id));
    });
  });
});
