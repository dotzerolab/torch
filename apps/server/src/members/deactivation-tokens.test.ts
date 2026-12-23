// Deactivating a member ends every credential of a connected client in the same transaction, as it ends their
// sessions: a reactivation (or an accepted invitation) must never bring one back.
import { mcpGrant, member, memberToken, oauthCode } from '@torch/shared/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { acceptInvite, createInvite } from '../invites/service.ts';
import { actorOf, auditRows, successOf, txidOf } from '../test/admin-helpers.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createMemberTokenAuth } from '../tokens/authenticate.ts';
import { generateSecret } from '../tokens/format.ts';
import { createPersonalToken } from '../tokens/personal.ts';
import { setMemberActive } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[members/deactivation-tokens.test] SKIPPED the deactivation tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const bearer = (secret: string) =>
  new Request('http://localhost/mcp', { headers: { authorization: `Bearer ${secret}` } });

describe.skipIf(!databaseUrl)('deactivation revokes tokens and connections', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const owner = await actorOf(db, f.workspaceId, f.members.owner.id);
    return { db, f, owner, auth: createMemberTokenAuth({ orm: db.orm }) };
  }

  it('deactivate then reactivate leaves personal and access tokens refused', async () => {
    const { db, f, owner, auth } = await setup();
    const personal = await makePersonalToken(db, f);
    const access = await makeConnection(db, f);
    expect(await auth.authenticate(bearer(personal.secret))).not.toBeNull();
    expect(await auth.authenticate(bearer(access.secret))).not.toBeNull();

    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, false));
    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, true));

    expect(await auth.authenticate(bearer(personal.secret))).toBeNull();
    expect(await auth.authenticate(bearer(access.secret))).toBeNull();
    // The rows say it: revoked, not merely hidden by the deactivated flag.
    const tokens = await db.orm
      .select()
      .from(memberToken)
      .where(eq(memberToken.memberId, f.members.member.id));
    for (const row of tokens) expect(row.revokedAt).toBeInstanceOf(Date);
    const [grant] = await db.orm
      .select()
      .from(mcpGrant)
      .where(eq(mcpGrant.id, access.grantId as string));
    expect(grant?.revokedAt).toBeInstanceOf(Date);
    // A token made after the return works.
    const fresh = await createPersonalToken(
      db.orm,
      await actorOf(db, f.workspaceId, f.members.member.id),
      { name: 'after', scopes: ['read'] },
    );
    expect(await auth.authenticate(bearer(successOf(fresh).secret))).not.toBeNull();
  });

  it('the same when the person comes back through an accepted invitation', async () => {
    const { db, f, owner, auth } = await setup();
    const personal = await makePersonalToken(db, f);
    const access = await makeConnection(db, f);
    const [row] = await db.orm.select().from(member).where(eq(member.id, f.members.member.id));
    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, false));
    const now = new Date();
    const invite = successOf(
      await createInvite(
        db.orm,
        owner,
        { email: row?.email as string, role: 'member', teamIds: [] },
        { now },
      ),
    );

    const accepted = successOf(
      await acceptInvite(db.orm, { token: invite.token, name: 'Back Again', now, userAgent: null }),
    );

    expect(accepted.memberId).toBe(f.members.member.id);
    const [back] = await db.orm.select().from(member).where(eq(member.id, f.members.member.id));
    expect(back?.deactivatedAt).toBeNull();
    expect(await auth.authenticate(bearer(personal.secret))).toBeNull();
    expect(await auth.authenticate(bearer(access.secret))).toBeNull();
  });

  it('a token created at the same time as the deactivation ends refused or revoked', async () => {
    const { db, f, owner, auth } = await setup();
    const person = await actorOf(db, f.workspaceId, f.members.member.id);

    const [made, deactivated] = await Promise.all([
      Promise.all(
        Array.from({ length: 6 }, (_, n) =>
          createPersonalToken(db.orm, person, { name: `race ${n}`, scopes: ['read'] }),
        ),
      ),
      setMemberActive(db.orm, owner, f.members.member.id, false),
    ]);
    txidOf(deactivated);
    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, true));

    // Whichever order the database chose, no token of the person works after they came back.
    for (const result of made) {
      if (result.ok) expect(await auth.authenticate(bearer(result.value.secret))).toBeNull();
    }
    const live = await db.orm
      .select()
      .from(memberToken)
      .where(and(eq(memberToken.memberId, f.members.member.id), isNull(memberToken.revokedAt)));
    expect(live).toEqual([]);
  });

  it('a code issued before the deactivation is spent by it, and a reactivation does not bring it back', async () => {
    const { db, f, owner } = await setup();
    const code = async (memberId: string) => {
      const made = generateSecret('code');
      await db.orm.insert(oauthCode).values({
        codeHash: made.hash,
        workspaceId: f.workspaceId,
        memberId,
        clientId: 'https://client.example.test/metadata.json',
        clientKind: 'cimd',
        clientName: 'Example client',
        redirectUri: 'https://client.example.test/callback',
        codeChallenge: 'a'.repeat(43),
        scopes: ['read'],
        resource: 'http://app.example.test/mcp',
        expiresAt: new Date(Date.now() + 60_000),
      });
      return made.hash;
    };
    const mine = await code(f.members.member.id);
    const theirs = await code(f.members.guest.id);

    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, false));
    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, true));

    const [spent] = await db.orm.select().from(oauthCode).where(eq(oauthCode.codeHash, mine));
    const [other] = await db.orm.select().from(oauthCode).where(eq(oauthCode.codeHash, theirs));
    expect(spent?.usedAt).toBeInstanceOf(Date);
    expect(other?.usedAt).toBeNull();
  });

  it("another member's tokens and connections stay live", async () => {
    const { db, f, owner, auth } = await setup();
    const bystander = await makePersonalToken(db, f, { memberId: f.members.guest.id });
    const bystanderConnection = await makeConnection(db, f, { memberId: f.members.admin.id });

    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, false));

    expect(await auth.authenticate(bearer(bystander.secret))).not.toBeNull();
    expect(await auth.authenticate(bearer(bystanderConnection.secret))).not.toBeNull();
  });

  it('the audit entry counts what was revoked, and nothing else is in it', async () => {
    const { db, f, owner } = await setup();
    await makePersonalToken(db, f);
    await makePersonalToken(db, f);
    await makeConnection(db, f);
    // An already revoked token and an expired one are not counted.
    const gone = await makePersonalToken(db, f);
    await db.orm
      .update(memberToken)
      .set({ revokedAt: new Date() })
      .where(eq(memberToken.id, gone.tokenId));

    txidOf(await setMemberActive(db.orm, owner, f.members.member.id, false));

    const [entry] = (await auditRows(db, f.workspaceId)).filter(
      (row) => row.action === 'member.deactivated',
    );
    // Two personal tokens and the access token of the connection are tokens; the connection is the one grant.
    expect(entry?.metadata).toEqual({ role: 'member', tokens: 3, grants: 1 });
  });

  it('deactivating a member with no tokens writes zero counts', async () => {
    const { db, f, owner } = await setup();

    txidOf(await setMemberActive(db.orm, owner, f.members.guest.id, false));

    const [entry] = await auditRows(db, f.workspaceId);
    expect(entry?.metadata).toEqual({ role: 'guest', tokens: 0, grants: 0 });
  });
});
