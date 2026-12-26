// A team the import wrote and has not published (or holds back at publishing) is not here yet for whoever reads the report:
// nobody sees it in the product, so the lines about it are judged as for a team that does not exist.
import { externalRef, importConnection, importRun, team } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import { OPTIONS, testSecrets } from '../../test/import-runs.ts';
import { actorOf } from '../../test/issue-helpers.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { importedId } from '../ids.ts';
import { readerOf } from './reader.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)(
  'the reader of a report and a team that is not published (Postgres)',
  () => {
    const database = useSharedDatabase();

    async function world(published: boolean) {
      const db = database();
      const f = await createWorkspaceFixture(db.orm);
      const w = f.workspaceId;
      const id = importedId(w, 'team', 'team-a');
      await db.orm.insert(team).values({
        id,
        workspaceId: w,
        key: 'IMP',
        name: 'Imported',
        private: true,
        movingFrom: 'linear',
      });
      await db.orm.insert(externalRef).values({
        workspaceId: w,
        subjectType: 'team',
        subjectId: id,
        source: 'linear',
        externalId: 'team-a',
        base: published ? { private: 'x' } : { unpublished: '1' },
      });
      const [connection] = await db.orm
        .insert(importConnection)
        .values({
          workspaceId: w,
          source: 'linear',
          orgId: 'org-1',
          orgName: 'Orchard',
          orgUrlKeys: ['orchard'],
          keyOwnerName: 'Ada',
          createdBy: f.members.owner.id,
          expiresAt: new Date(Date.now() + 86_400_000),
        })
        .returning();
      const [run] = await db.orm
        .insert(importRun)
        .values({
          workspaceId: w,
          connectionId: (connection as { id: string }).id,
          kind: 'import',
          options: { ...OPTIONS, teamIds: ['team-a'] },
          optionsHash: 'a'.repeat(64),
          startedBy: f.members.owner.id,
          // The other tool says the team is private: only the person who typed the key sees it there.
          summary: { teams: [{ externalId: 'team-a', private: true }] },
        })
        .returning();
      void testSecrets;
      return { db, f, run: run as typeof importRun.$inferSelect };
    }

    const seen = async (w: Awaited<ReturnType<typeof world>>, who: 'owner' | 'admin') => {
      const actor = await actorOf(w.db, w.f, who);
      return w.db.orm.transaction(async (tx) =>
        (await readerOf(tx, actor, w.run)).seesTeam('team-a'),
      );
    };

    it('is seen by the person who typed the key and by nobody else, though a private team of this workspace has no member', async () => {
      const w = await world(false);
      expect(await seen(w, 'owner')).toBe(true);
      expect(await seen(w, 'admin')).toBe(false);
    });

    it('once published it is judged as any team here: a private one without them is not seen', async () => {
      const w = await world(true);
      expect(await seen(w, 'owner')).toBe(false);
      await w.db.orm
        .update(team)
        .set({ private: false })
        .where(eq(team.workspaceId, w.f.workspaceId));
      expect(await seen(w, 'admin')).toBe(true);
    });
  },
);
