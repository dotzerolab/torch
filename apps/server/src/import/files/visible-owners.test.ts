// The report asks who sees the object that holds a file for a whole page at once; the answer must be the one the single
// check (`seesOwner`) gives for each object, for every role and every kind of owner.
import {
  document,
  initiative,
  project,
  projectTeam,
  projectUpdate,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { actorOf } from '../../test/admin-helpers.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { freshTeam, makeIssue } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { seesOwner, visibleOwnerIds } from './embedded.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('visibleOwnerIds', () => {
  const getDb = useSharedDatabase();

  it('answers like seesOwner for every kind of owner and every role, in one pass per type', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const open = await freshTeam(db, f, 'VO1');
    const closed = await freshTeam(db, f, 'VO2');
    // The second team is private and only the owner and the member are in it.
    await db.orm.update(team).set({ private: true }).where(eq(team.id, closed.team.id));
    for (const who of ['admin', 'guest'] as const)
      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, closed.team.id), eq(teamMember.memberId, f.members[who].id)),
        );

    const owner = f.members.owner.id;
    const newProject = async (teamIds: string[]) => {
      const [row] = await db.orm
        .insert(project)
        .values({ workspaceId: f.workspaceId, name: 'Owner of files', createdBy: owner })
        .returning({ id: project.id });
      if (!row) throw new Error('no project');
      await db.orm
        .insert(projectTeam)
        .values(
          teamIds.map((teamId) => ({ workspaceId: f.workspaceId, projectId: row.id, teamId })),
        );
      return row.id;
    };
    const newDocument = async (teamId: string) => {
      const [row] = await db.orm
        .insert(document)
        .values({
          workspaceId: f.workspaceId,
          teamId,
          title: 'Doc',
          createdBy: owner,
          updatedBy: owner,
        })
        .returning({ id: document.id });
      if (!row) throw new Error('no document');
      return row.id;
    };
    const closedProject = await newProject([closed.team.id]);
    const [update] = await db.orm
      .insert(projectUpdate)
      .values({
        workspaceId: f.workspaceId,
        projectId: closedProject,
        authorId: owner,
        health: 'on_track',
        body: 'Update',
      })
      .returning({ id: projectUpdate.id });
    const [ini] = await db.orm
      .insert(initiative)
      .values({ workspaceId: f.workspaceId, name: 'Initiative', ownerId: owner })
      .returning({ id: initiative.id });
    if (!update || !ini) throw new Error('rows missing');
    const owners: Record<string, string[]> = {
      issue: [
        (await makeIssue(db, f, open.team.id, 'A')).id,
        (await makeIssue(db, f, closed.team.id, 'B')).id,
      ],
      document: [await newDocument(open.team.id), await newDocument(closed.team.id)],
      project: [
        await newProject([open.team.id]),
        closedProject,
        await newProject([open.team.id, closed.team.id]),
      ],
      project_update: [update.id],
      initiative: [ini.id],
      nothing: [crypto.randomUUID()],
    };

    for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
      const actor = await actorOf(db, f.workspaceId, f.members[who].id);
      await db.orm.transaction(async (tx) => {
        for (const [ownerType, ids] of Object.entries(owners)) {
          const batch = await visibleOwnerIds(tx, actor, ownerType, [...ids, 'not-an-id']);
          for (const ownerId of ids)
            expect(batch.has(ownerId), `${who} ${ownerType}`).toBe(
              await seesOwner(tx, actor, { ownerType, ownerId }),
            );
        }
      });
    }
  });
});
