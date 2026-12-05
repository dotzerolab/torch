// `lookupMemberByEmail`: the one way an integrator finds a person (to name an assignee, say). The address must match
// exactly, the person must belong to a team the actor sees, and the answer is `{ id, name, handle }`: never an email.
// A person who does not exist and one the actor may not see give the very same answer.
import { member, teamMember } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadClientActor } from '../permissions/load-actor.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { lookupMemberByEmail } from './lookup.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[members/lookup.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const NOBODY = { ok: true, value: [] };

describe.skipIf(!databaseUrl)('lookupMemberByEmail', () => {
  const getDb = useSharedDatabase();

  /** A workspace and the actor of a service account listed in ENG only. */
  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id] });
    const actor = await loadClientActor(db.orm, f.workspaceId, made.accountId, 'api', 'service');
    if (!actor) throw new Error('no actor for the account');
    return { db, f, actor, made };
  }

  it('finds a person of a listed team by the exact address, in any letter case and with spaces around it', async () => {
    const w = await world();
    const person = w.f.members.member;

    for (const typed of [person.email, person.email.toUpperCase(), `  ${person.email}\t`]) {
      const found = await lookupMemberByEmail(w.db.orm, w.actor, typed);
      expect(found, typed).toEqual({
        ok: true,
        value: [{ id: person.id, name: person.name, handle: person.handle }],
      });
    }
  });

  it('answers exactly id, name and handle: the type has no email and neither has the value', async () => {
    const w = await world();

    const found = await lookupMemberByEmail(w.db.orm, w.actor, w.f.members.admin.email);

    if (!found.ok) throw new Error('refused');
    expect(Object.keys(found.value[0] ?? {}).sort()).toEqual(['handle', 'id', 'name']);
    expect(JSON.stringify(found)).not.toContain('@');
  });

  it('unknown, outside the listed teams, deactivated, a service account and a partial address are all the same empty answer', async () => {
    const w = await world();
    const { db, f } = w;
    // In a private team the account is not listed in.
    const outside = await addMember(db.orm, f.workspaceId, 'member', {
      teamIds: [f.teams.ops.id],
    });
    // A person of ENG who is no longer active.
    const gone = await addMember(db.orm, f.workspaceId, 'member', { teamIds: [f.teams.eng.id] });
    await db.orm.update(member).set({ deactivatedAt: new Date() }).where(eq(member.id, gone.id));
    // A person who is in no team at all.
    const teamless = await addMember(db.orm, f.workspaceId, 'member');
    const [account] = await db.orm.select().from(member).where(eq(member.id, w.made.accountId));
    const inEng = f.members.member.email;

    const asked = [
      'nobody@example.test',
      outside.email,
      gone.email,
      teamless.email,
      account?.email ?? '',
      // A prefix, a suffix and a neighbour of a real address are not that address.
      inEng.slice(0, -2),
      `x${inEng}`,
      inEng.replace('@', '_@'),
      f.members.owner.email.replace(/^[^@]+/, '%'),
    ];

    for (const address of asked) {
      expect(await lookupMemberByEmail(db.orm, w.actor, address), address).toEqual(NOBODY);
    }
  });

  it('is scoped to the actor’s workspace: the same address in another workspace is not found', async () => {
    const w = await world();
    const other = await createWorkspaceFixture(w.db.orm, {
      email: { member: `shared-${crypto.randomUUID().slice(0, 8)}@example.test` },
    });

    expect(await lookupMemberByEmail(w.db.orm, w.actor, other.members.member.email)).toEqual(
      NOBODY,
    );
  });

  it('sees through the stored memberships, not the actor object: a team the account was removed from finds nobody', async () => {
    const w = await world();
    const target = w.f.members.member;
    expect((await lookupMemberByEmail(w.db.orm, w.actor, target.email)).ok).toBe(true);

    await w.db.orm.delete(teamMember).where(eq(teamMember.memberId, w.made.accountId));

    // The actor object still lists ENG; the stored rows no longer do.
    expect(await lookupMemberByEmail(w.db.orm, w.actor, target.email)).toEqual(NOBODY);
  });

  it('a person in two listed teams is found once, and a person leaving the team is not found any more', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const second = await freshTeam(db, f, 'TWO');
    const made = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id, second.team.id] });
    const actor = await loadClientActor(db.orm, f.workspaceId, made.accountId, 'api', 'service');
    if (!actor) throw new Error('no actor');
    const both = f.members.admin;

    const twice = await lookupMemberByEmail(db.orm, actor, both.email);
    expect(twice.ok && twice.value.map((entry) => entry.id)).toEqual([both.id]);

    await db.orm.delete(teamMember).where(eq(teamMember.memberId, both.id));
    expect(await lookupMemberByEmail(db.orm, actor, both.email)).toEqual(NOBODY);
  });

  it('a stale actor of a deactivated account is 401, never an answer', async () => {
    const w = await world();
    await w.db.orm
      .update(member)
      .set({ deactivatedAt: new Date() })
      .where(eq(member.id, w.made.accountId));

    expect(await lookupMemberByEmail(w.db.orm, w.actor, w.f.members.member.email)).toEqual({
      ok: false,
      code: 'unauthenticated',
      status: 401,
    });
  });

  it('a person of the workspace asking (not an account) gets the same rule: only the teams they see', async () => {
    const w = await world();
    const guest = await actorOf(w.db, w.f, 'guest');

    const found = await lookupMemberByEmail(w.db.orm, guest, w.f.members.owner.email);

    // The owner is in ENG, a team the guest is in.
    expect(found.ok && found.value.map((entry) => entry.id)).toEqual([w.f.members.owner.id]);
    const opsOnly = await addMember(w.db.orm, w.f.workspaceId, 'member', {
      teamIds: [w.f.teams.ops.id],
    });
    expect(await lookupMemberByEmail(w.db.orm, guest, opsOnly.email)).toEqual(NOBODY);
  });
});
