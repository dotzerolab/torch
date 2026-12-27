// Importing some of the teams of the source, which is what most people do first. What the chosen teams share with the others
// (an initiative led by another team, a project, a relation, a parent) must neither stop the run nor bring the others here.
import { event, externalRef, projectTeam, team } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWholeSource, type WholeSource, wholeImport } from '../../test/linear/whole-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { importedId } from '../ids.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('importing some of the teams (Postgres)', () => {
  const database = useSharedDatabase();
  let source: WholeSource;

  beforeAll(async () => {
    source = await startWholeSource();
  });
  afterAll(async () => {
    await source.fake.stop();
  });

  it.each([
    { chosen: ['ENG'] },
    { chosen: ['OPS'] },
    { chosen: ['LAB'] },
    { chosen: ['OLD'] },
    { chosen: ['ENG', 'OLD'] },
    { chosen: ['OPS', 'LAB', 'OLD'] },
  ])(
    '$chosen: the run ends, twice, and nothing of another team is here',
    async ({ chosen }) => {
      const ids = chosen.map((key) => `team-${key.toLowerCase()}`);
      const { orm, w, importOnce, sent, afterRun } = await wholeImport(database(), source, ids);
      for (let n = 0; n < 2; n++) {
        await afterRun(await importOnce());
        const here = await orm
          .select({ key: team.key })
          .from(team)
          .where(and(eq(team.workspaceId, w), eq(team.movingFrom, 'linear')));
        expect(here.map((t) => t.key).sort()).toEqual([...chosen].sort());
        const refs = await orm
          .select({ id: externalRef.externalId })
          .from(externalRef)
          .where(and(eq(externalRef.workspaceId, w), eq(externalRef.subjectType, 'team')));
        expect(refs.map((r) => r.id).sort()).toEqual([...ids].sort());
        // A project is here for its teams that are here, never for the others alone.
        const projects = await orm
          .select({ id: externalRef.subjectId })
          .from(externalRef)
          .where(and(eq(externalRef.workspaceId, w), eq(externalRef.subjectType, 'project')));
        const placed = await orm
          .select({ id: projectTeam.projectId })
          .from(projectTeam)
          .where(eq(projectTeam.workspaceId, w));
        expect(new Set(placed.map((p) => p.id))).toEqual(new Set(projects.map((p) => p.id)));
        expect((await sent()).mails).toBe(0);
        expect((await sent()).notifications).toBe(0);
      }
      // One event for each chosen team, from the first run: the second changed nothing.
      const events = await orm
        .select({ teamId: event.teamId })
        .from(event)
        .where(and(eq(event.workspaceId, w), eq(event.type, 'import.completed')));
      expect(events.map((e) => e.teamId).sort()).toEqual(
        ids.map((id) => importedId(w, 'team', id)).sort(),
      );
    },
    180_000,
  );
});
