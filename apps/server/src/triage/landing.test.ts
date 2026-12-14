import { team, teamMember, workflowState } from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { createIssue } from '../issues/create-issue.ts';
import { type ClientActor, loadClientActor } from '../permissions/load-actor.ts';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[triage/landing.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

type Who = keyof WorkspaceFixture['members'];

describe.skipIf(!databaseUrl)('the landing state of a new issue', () => {
  const getDb = useSharedDatabase();

  const person = async (db: Db, f: WorkspaceFixture, who: Who): Promise<ClientActor> => {
    const actor = await loadClientActor(db.orm, f.workspaceId, f.members[who].id, 'web');
    if (!actor) throw new Error(`no actor for ${who}`);
    return actor;
  };

  /** A service account (an integrator) that belongs to `teamId`, as the actor of a call made with its token. */
  const integrator = async (db: Db, f: WorkspaceFixture, teamId: string): Promise<ClientActor> => {
    const { accountId } = await makeServiceToken(db, f, { teamIds: [teamId] });
    const actor = await loadClientActor(db.orm, f.workspaceId, accountId, 'api', 'service');
    if (!actor) throw new Error('no actor for the integrator');
    return actor;
  };

  /** A public team with the default workflow (a triage state included) that every role of the fixture belongs to. */
  async function freshTeam(
    db: Db,
    f: WorkspaceFixture,
    key: string,
    opts: { triage: boolean; withoutTriageState?: boolean; archiveTriageState?: boolean },
  ) {
    const [created] = await db.orm
      .insert(team)
      .values({
        workspaceId: f.workspaceId,
        key,
        name: `Team ${key}`,
        triageEnabled: opts.triage,
      })
      .returning();
    if (!created) throw new Error('team insert returned no row');
    const defaults = defaultWorkflowStates().filter(
      (state) => !(opts.withoutTriageState && state.type === 'triage'),
    );
    const states = await db.orm
      .insert(workflowState)
      .values(
        defaults.map((state) => ({
          workspaceId: f.workspaceId,
          teamId: created.id,
          ...state,
          archivedAt: opts.archiveTriageState && state.type === 'triage' ? new Date() : null,
        })),
      )
      .returning();
    await db.orm.insert(teamMember).values(
      (['owner', 'admin', 'member', 'guest'] as const).map((who) => ({
        workspaceId: f.workspaceId,
        teamId: created.id,
        memberId: f.members[who].id,
      })),
    );
    const stateId = (type: (typeof states)[number]['type']) => {
      const found = states.find((state) => state.type === type);
      if (!found) throw new Error(`no ${type} state`);
      return found.id;
    };
    return { team: created, stateId };
  }

  const stateOfNewIssue = async (actor: ClientActor, teamId: string, stateId?: string) => {
    const result = await createIssue(getDb().orm, actor, {
      teamId,
      title: 'Something is broken',
      ...(stateId ? { stateId } : {}),
    });
    if (!result.ok) throw new Error(`create refused: ${result.error.code}`);
    return result.body.issue.stateId;
  };

  it('triage on: a guest’s new issue lands in Triage; a member’s lands in Backlog; an integrator’s lands in Triage', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'TRG', { triage: true });

    expect(await stateOfNewIssue(await person(db, f, 'guest'), t.team.id)).toBe(
      t.stateId('triage'),
    );
    expect(await stateOfNewIssue(await person(db, f, 'member'), t.team.id)).toBe(
      t.stateId('backlog'),
    );
    expect(await stateOfNewIssue(await person(db, f, 'admin'), t.team.id)).toBe(
      t.stateId('backlog'),
    );
    expect(await stateOfNewIssue(await integrator(db, f, t.team.id), t.team.id)).toBe(
      t.stateId('triage'),
    );
  });

  it('triage off: unchanged for everybody', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'OFF', { triage: false });

    expect(await stateOfNewIssue(await person(db, f, 'guest'), t.team.id)).toBe(
      t.stateId('backlog'),
    );
    expect(await stateOfNewIssue(await person(db, f, 'owner'), t.team.id)).toBe(
      t.stateId('backlog'),
    );
    expect(await stateOfNewIssue(await integrator(db, f, t.team.id), t.team.id)).toBe(
      t.stateId('backlog'),
    );
  });

  it('an explicit stateId is honoured for a service account, and for a member, admin or owner; a guest’s is ignored', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'EXP', { triage: true });

    expect(
      await stateOfNewIssue(await integrator(db, f, t.team.id), t.team.id, t.stateId('backlog')),
    ).toBe(t.stateId('backlog'));
    for (const who of ['member', 'admin', 'owner'] as const) {
      expect(
        await stateOfNewIssue(await person(db, f, who), t.team.id, t.stateId('unstarted')),
      ).toBe(t.stateId('unstarted'));
    }
  });

  it('triage on: a guest who asks for a stateId still lands in Triage, with no error, whatever the id is', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'GLK', { triage: true });
    const other = await freshTeam(db, f, 'GLO', { triage: true });
    const guest = await person(db, f, 'guest');

    for (const asked of [
      t.stateId('unstarted'),
      t.stateId('backlog'),
      t.stateId('completed'),
      t.stateId('triage'),
      // A state of another team, and an id that is nothing at all: ignored, not refused.
      other.stateId('unstarted'),
      '00000000-0000-4000-8000-000000000000',
    ]) {
      expect(await stateOfNewIssue(guest, t.team.id, asked)).toBe(t.stateId('triage'));
    }
  });

  it('triage on but no usable triage state: a guest’s requested stateId is ignored too, the issue lands in Backlog', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const none = await freshTeam(db, f, 'GLN', { triage: true, withoutTriageState: true });

    expect(
      await stateOfNewIssue(await person(db, f, 'guest'), none.team.id, none.stateId('unstarted')),
    ).toBe(none.stateId('backlog'));
  });

  it('triage off: a guest’s stateId is honoured as before', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'GLF', { triage: false });

    expect(
      await stateOfNewIssue(await person(db, f, 'guest'), t.team.id, t.stateId('unstarted')),
    ).toBe(t.stateId('unstarted'));
  });

  it('no triage state, or an archived one: falls back to backlog without throwing', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const none = await freshTeam(db, f, 'NOT', { triage: true, withoutTriageState: true });
    const archived = await freshTeam(db, f, 'ARC', { triage: true, archiveTriageState: true });

    const guest = await person(db, f, 'guest');
    expect(await stateOfNewIssue(guest, none.team.id)).toBe(none.stateId('backlog'));
    expect(await stateOfNewIssue(guest, archived.team.id)).toBe(archived.stateId('backlog'));
    expect(await stateOfNewIssue(await integrator(db, f, archived.team.id), archived.team.id)).toBe(
      archived.stateId('backlog'),
    );
  });

  it('the team’s switch is read inside the create: turning triage off first sends the guest to Backlog', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, 'SWT', { triage: true });
    const guest = await person(db, f, 'guest');

    expect(await stateOfNewIssue(guest, t.team.id)).toBe(t.stateId('triage'));
    await db.orm.update(team).set({ triageEnabled: false }).where(eq(team.id, t.team.id));
    expect(await stateOfNewIssue(guest, t.team.id)).toBe(t.stateId('backlog'));
  });

  it('the create answer has the same shape with triage on and off (the state id differs)', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const on = await freshTeam(db, f, 'SHA', { triage: true });
    const off = await freshTeam(db, f, 'SHB', { triage: false });
    const guest = await person(db, f, 'guest');

    const a = await createIssue(db.orm, guest, { teamId: on.team.id, title: 'Same' });
    const b = await createIssue(db.orm, guest, { teamId: off.team.id, title: 'Same' });
    if (!a.ok || !b.ok) throw new Error('create refused');

    expect(Object.keys(a.body.issue).sort()).toEqual(Object.keys(b.body.issue).sort());
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort());
    expect(a.body.issue.stateId).not.toBe(b.body.issue.stateId);
  });
});
