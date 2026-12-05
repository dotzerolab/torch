// `getIssue`: one issue by id or by identifier (`ENG-12`), for the actor's own view of the workspace. What the actor
// cannot see answers exactly like what does not exist: a hidden team, another workspace, a number nobody used and a
// malformed reference are the same failure, so the call is no way to learn what is there.
import { member, team, teamMember } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, newLabel } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { archiveIssue } from './archive.ts';
import { getIssue } from './get-issue.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[issues/get-issue.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('getIssue', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const owner = await actorOf(db, f, 'owner');
    const guest = await actorOf(db, f, 'guest');
    const label = await newLabel(db, f, 'Bug');
    const made = await makeIssue(db, f, f.teams.eng.id, 'Read me', {
      description: 'The full text',
      labelIds: [label.id],
      externalRef: { source: 'crm', id: 'case-7', url: 'https://crm.example.test/7' },
    });
    return { db, f, owner, guest, label, made, identifier: `ENG-${made.number}` };
  }

  it('finds an issue by its id and by its identifier (in any letter case), with the description', async () => {
    const w = await world();

    for (const ref of [w.made.id, w.identifier, w.identifier.toLowerCase()]) {
      const found = await getIssue(w.db.orm, w.owner, ref);
      expect(found, ref).toMatchObject({ ok: true });
      if (!found.ok) continue;
      expect(found.value).toMatchObject({
        id: w.made.id,
        identifier: w.identifier,
        title: 'Read me',
        description: 'The full text',
        labelIds: [w.label.id],
        externalRefs: [{ source: 'crm', id: 'case-7', url: 'https://crm.example.test/7' }],
      });
    }
  });

  it('answers 404 for a hidden team, an unknown number, an unknown id and a malformed reference alike', async () => {
    const w = await world();
    const opsIssue = w.f.issues.ops[0];
    if (!opsIssue) throw new Error('no ops fixture issue');
    const refs = [
      opsIssue.id,
      `OPS-${opsIssue.number}`,
      // Ids are canonical lower case everywhere in the API: the same id in capitals is not an id.
      w.made.id.toUpperCase(),
      'ENG-999999',
      '00000000-0000-4000-8000-000000000000',
      'nonsense',
      '',
      'ENG-',
      'ENG-0x1',
      `ENG-${'9'.repeat(30)}`,
      'TOOLONGKEY-1',
    ];

    const answers = await Promise.all(refs.map((ref) => getIssue(w.db.orm, w.guest, ref)));

    for (const [index, answer] of answers.entries()) {
      expect(answer, refs[index]).toEqual({
        ok: false,
        code: 'not_found',
        status: 404,
      });
    }
  });

  it('does not find an issue of another workspace, by id or by an identifier that is also its own team key', async () => {
    const w = await world();
    const other = await createWorkspaceFixture(w.db.orm);
    const foreign = await makeIssue(w.db, other, other.teams.eng.id, 'Elsewhere');
    const mine = await getIssue(w.db.orm, w.owner, `ENG-${foreign.number}`);

    expect(await getIssue(w.db.orm, w.owner, foreign.id)).toMatchObject({ ok: false, status: 404 });
    // The same key and number in this workspace is this workspace's issue, never the other one.
    if (mine.ok) expect(mine.value.id).not.toBe(foreign.id);
  });

  it('a guest reads the issues of its own teams and nothing of the others', async () => {
    const w = await world();
    const inTeam = await getIssue(w.db.orm, w.guest, w.identifier);
    expect(inTeam).toMatchObject({ ok: true });

    // The guest leaves ENG: the same call is now a 404, with no trace of the issue.
    await w.db.orm
      .delete(teamMember)
      .where(
        and(eq(teamMember.memberId, w.f.members.guest.id), eq(teamMember.teamId, w.f.teams.eng.id)),
      );
    const gone = await getIssue(w.db.orm, await actorOf(w.db, w.f, 'guest'), w.identifier);
    expect(gone).toEqual({ ok: false, code: 'not_found', status: 404 });
  });

  it('reads the actor as the database says now: a deactivated member is 401, a stale team list gets nothing', async () => {
    const w = await world();
    const stale = await actorOf(w.db, w.f, 'guest');
    await w.db.orm.delete(teamMember).where(eq(teamMember.memberId, w.f.members.guest.id));

    // The actor object still lists ENG; the stored memberships no longer do.
    expect(await getIssue(w.db.orm, stale, w.identifier)).toEqual({
      ok: false,
      code: 'not_found',
      status: 404,
    });

    await w.db.orm
      .update(member)
      .set({ deactivatedAt: new Date() })
      .where(eq(member.id, w.f.members.guest.id));
    expect(await getIssue(w.db.orm, stale, w.identifier)).toEqual({
      ok: false,
      code: 'unauthenticated',
      status: 401,
    });
  });

  it('shows an archived issue, with archivedAt, and a private team to its members only', async () => {
    const w = await world();
    const archived = await archiveIssue(w.db.orm, w.owner, w.made.id);
    expect(archived.ok).toBe(true);
    const found = await getIssue(w.db.orm, w.owner, w.identifier);
    expect(found.ok && found.value.archivedAt).toEqual(expect.any(String));

    const secret = await freshTeam(w.db, w.f, 'SEC');
    await w.db.orm.update(team).set({ private: true }).where(eq(team.id, secret.team.id));
    await w.db.orm
      .delete(teamMember)
      .where(
        and(eq(teamMember.teamId, secret.team.id), eq(teamMember.memberId, w.f.members.member.id)),
      );
    const hidden = await makeIssue(w.db, w.f, secret.team.id, 'Hidden');
    const asMember = await actorOf(w.db, w.f, 'member');

    expect(await getIssue(w.db.orm, asMember, `SEC-${hidden.number}`)).toEqual({
      ok: false,
      code: 'not_found',
      status: 404,
    });
    expect(await getIssue(w.db.orm, w.owner, `SEC-${hidden.number}`)).toMatchObject({ ok: true });
  });
});
