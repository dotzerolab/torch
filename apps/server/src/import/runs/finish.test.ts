// Finishing the move of a team, seen from the next run: a team that was finished is never imported into again.
import { importNote, importRun, team } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { actorOf } from '../../test/admin-helpers.ts';
import { testSecrets } from '../../test/import-runs.ts';
import { contextFor, copyRun, prepareWorkspace, useFileHosts } from '../../test/linear/plan-run.ts';
import { stageSmallWorld } from '../../test/linear/staged.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { importedId } from '../ids.ts';
import { PlanStop, planPhase } from '../plan.ts';
import { createImportService } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('after the move of a team is finished', () => {
  const database = useSharedDatabase();

  it('a later run that names the team has a blocker, team_finished, and an import of it stops before it writes', async () => {
    const db = database();
    const staged = await stageSmallWorld(db);
    await prepareWorkspace(db.orm, staged);
    useFileHosts(staged.fileHosts);
    const fixture = staged.run.fixture;
    const options = {
      teamIds: ['team-eng'],
      privateTeamIds: [],
      emailOverrides: {},
      workspaceDocumentsTeamId: null,
      conflicts: 'keep_local' as const,
      confirmExposure: false,
    };
    // The team as an earlier import made it: held, with the identifier the source gives it.
    const teamId = importedId(fixture.workspaceId, 'team', 'team-eng');
    await db.orm.insert(team).values({
      id: teamId,
      workspaceId: fixture.workspaceId,
      key: 'ENG',
      name: 'Engineering',
      movingFrom: 'linear',
    });

    const service = createImportService({ orm: db.orm, secrets: testSecrets() });
    const admin = await actorOf(db, fixture.workspaceId, fixture.members.admin.id);

    // While it is held, a run goes on into it.
    const before = await contextFor(db.orm, staged.run.runId, options);
    await planPhase(before);
    const heldNotes = await db.orm
      .select()
      .from(importNote)
      .where(eq(importNote.runId, staged.run.runId));
    expect(heldNotes.map((n) => n.code)).not.toContain('team_finished');

    // The first run is over: a move is finished between runs, never during one.
    await db.orm
      .update(importRun)
      .set({ status: 'done' })
      .where(eq(importRun.id, staged.run.runId));
    const finished = await service.finishMove(admin, { teamIds: [teamId] });
    expect(finished).toEqual({ ok: true, value: { finished: [teamId] } });

    // After it, the next run names the team: a blocker, and the report says which one.
    const next = await copyRun(db.orm, staged.run.runId, 'import', options, staged.run.runId);
    await expect(planPhase(await contextFor(db.orm, next, options))).rejects.toBeInstanceOf(
      PlanStop,
    );
    const notes = await db.orm.select().from(importNote).where(eq(importNote.runId, next));
    const blocker = notes.find((n) => n.code === 'team_finished');
    expect(blocker).toMatchObject({ severity: 'blocker', teamExternalId: 'team-eng' });
  });
});
