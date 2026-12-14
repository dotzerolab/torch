// A guest is locked into triage on a team that uses it: the state they ask for on create is ignored (landing.test.ts),
// and they can never move an issue out of a triage-type state, their own included (403 `triage_locked`, nothing written).
// Members, admins, owners and service accounts are not locked; a team with triage off locks nobody.
import { event, issue, issueActivity, team } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createIssue } from '../issues/create-issue.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { loadClientActor } from '../permissions/load-actor.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { newTriageIssue, personOf, triageTeam } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[triage/guest-lock.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('a guest cannot move an issue out of triage', () => {
  const getDb = useSharedDatabase();
  let counter = 0;
  const keyOf = () => `GT${(++counter).toString(36).toUpperCase().padStart(2, '0')}`;

  async function world(opts: { triage?: boolean } = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await triageTeam(db, f, keyOf(), opts);
    const guest = await personOf(db, f, 'guest');
    const row = async (id: string) => {
      const [found] = await db.orm.select().from(issue).where(eq(issue.id, id));
      if (!found) throw new Error('issue vanished');
      return found;
    };
    /** What a refused move must leave alone: the row, its history and the events of the workspace. */
    const trace = async (id: string) => ({
      row: await row(id),
      history: await db.orm.select().from(issueActivity).where(eq(issueActivity.issueId, id)),
      events: (await db.orm.select().from(event).where(eq(event.workspaceId, f.workspaceId)))
        .length,
    });
    return { db, f, t, guest, row, trace };
  }

  const LOCKED = { ok: false, code: 'triage_locked', status: 403 };

  it('refuses a guest’s move out of Triage with 403 triage_locked, their own issue included, and writes nothing', async () => {
    const { db, f, t, guest, row, trace } = await world();
    const mine = await newTriageIssue(db, f, t.team.id, 'Mine');
    const theirs = await newTriageIssue(db, f, t.team.id, 'Theirs', 'owner');
    expect((await row(mine)).stateId).toBe(t.stateId('triage'));
    const before = await trace(mine);

    for (const target of ['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const) {
      const answer = await updateIssue(db.orm, guest, mine, { stateId: t.stateId(target) });
      expect(answer).toMatchObject(LOCKED);
    }
    // Together with other fields the whole update is refused: the title does not change either.
    expect(
      await updateIssue(db.orm, guest, mine, { title: 'Renamed', stateId: t.stateId('backlog') }),
    ).toMatchObject(LOCKED);

    expect(await trace(mine)).toEqual(before);
    // An issue the guest did not create stays 403 forbidden: the edit rule comes first.
    expect(
      await updateIssue(db.orm, guest, theirs, { stateId: t.stateId('backlog') }),
    ).toMatchObject({ ok: false, code: 'forbidden', status: 403 });
  });

  it('a guest still edits the other fields of their issue in Triage, and may "move" it to the state it is in', async () => {
    const { db, f, t, guest, row } = await world();
    const mine = await newTriageIssue(db, f, t.team.id, 'Mine');

    expect(await updateIssue(db.orm, guest, mine, { title: 'Clearer title' })).toMatchObject({
      ok: true,
    });
    expect(
      await updateIssue(db.orm, guest, mine, { stateId: t.stateId('triage'), priority: 2 }),
    ).toMatchObject({ ok: true });
    const after = await row(mine);
    expect(after.title).toBe('Clearer title');
    expect(after.stateId).toBe(t.stateId('triage'));
  });

  it('a member, an admin and an owner move the same issue out of Triage', async () => {
    const { db, f, t, row } = await world();
    for (const who of ['member', 'admin', 'owner'] as const) {
      const id = await newTriageIssue(db, f, t.team.id, `For ${who}`);
      const answer = await updateIssue(db.orm, await personOf(db, f, who), id, {
        stateId: t.stateId('unstarted'),
      });
      expect(answer).toMatchObject({ ok: true });
      expect((await row(id)).stateId).toBe(t.stateId('unstarted'));
    }
  });

  it('a service account is not locked', async () => {
    const { db, f, t, row } = await world();
    const { accountId } = await makeServiceToken(db, f as WorkspaceFixture, {
      teamIds: [t.team.id],
    });
    const service = await loadClientActor(db.orm, f.workspaceId, accountId, 'api', 'service');
    if (!service) throw new Error('no actor for the service account');
    // The integrator creates the issue itself (it lands in Triage), so the edit rule lets it move it.
    const created = await createIssue(db.orm, service, {
      teamId: t.team.id,
      title: 'From an integrator',
    });
    if (!created.ok) throw new Error(`create refused: ${created.error.code}`);
    const id = created.body.issue.id;
    expect((await row(id)).stateId).toBe(t.stateId('triage'));

    expect(await updateIssue(db.orm, service, id, { stateId: t.stateId('backlog') })).toMatchObject(
      { ok: true },
    );
    expect((await row(id)).stateId).toBe(t.stateId('backlog'));
  });

  it('a guest’s move of an issue that is not in Triage is not touched by the lock', async () => {
    const { db, f, t, guest, row } = await world();
    const mine = await newTriageIssue(db, f, t.team.id, 'Mine');
    await updateIssue(db.orm, await personOf(db, f, 'member'), mine, {
      stateId: t.stateId('backlog'),
    });

    // Once a member has taken the issue out of Triage, the guest's own edit of the state is the ordinary one.
    expect(await updateIssue(db.orm, guest, mine, { stateId: t.stateId('started') })).toMatchObject(
      { ok: true },
    );
    expect((await row(mine)).stateId).toBe(t.stateId('started'));
  });

  it('triage off: a guest moves their issue as before, even out of a triage-type state', async () => {
    const { db, f, t, guest, row } = await world({ triage: false });
    const id = await newTriageIssue(db, f, t.team.id, 'Mine');

    expect(await updateIssue(db.orm, guest, id, { stateId: t.stateId('backlog') })).toMatchObject({
      ok: true,
    });
    expect((await row(id)).stateId).toBe(t.stateId('backlog'));
  });

  it('the lock follows the switch: turning triage off frees the guest, turning it on locks again', async () => {
    const { db, f, t, guest, row } = await world();
    const id = await newTriageIssue(db, f, t.team.id, 'Mine');
    await db.orm.update(team).set({ triageEnabled: false }).where(eq(team.id, t.team.id));
    expect(await updateIssue(db.orm, guest, id, { stateId: t.stateId('backlog') })).toMatchObject({
      ok: true,
    });
    await db.orm.update(team).set({ triageEnabled: true }).where(eq(team.id, t.team.id));
    await db.orm
      .update(issue)
      .set({ stateId: t.stateId('triage') })
      .where(eq(issue.id, id));
    expect(await updateIssue(db.orm, guest, id, { stateId: t.stateId('backlog') })).toMatchObject(
      LOCKED,
    );
    expect((await row(id)).stateId).toBe(t.stateId('triage'));
  });
});
