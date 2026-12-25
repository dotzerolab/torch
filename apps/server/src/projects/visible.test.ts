import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { project, projectTeam } from '@torch/shared/db/schema';
import { canSeeProject, type TeamAccess } from '@torch/shared/permissions';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { usableProject } from '../issues/planning-refs.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { loadVisibleProject, visibleProjectIds } from './visible.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/visible.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

describe('one visibility rule for projects (no database)', () => {
  // A project is read in exactly one module. Every query of the table lives in `projects/visible.ts`, where the rule is
  // written once; a second module that selects from it would be a second rule. The one allowed exception is the check
  // an issue makes on the project it is assigned to (`issues/planning-refs.ts`), which applies the same shared rule
  // (`canSeeProject`) to the project's teams and is held to `visibleProjectIds` by the agreement test below.
  // `import/here.ts` reads a project by the ids an import derived, only to compare it with what a source says (a dry
  // run shows nobody a project): it never answers a person.
  const READERS_OF_THE_PROJECT_TABLE = new Set(['issues/planning-refs.ts', 'import/here.ts']);
  const READS = /\b(?:from|(?:inner|left|right|cross|full)?[jJ]oin)\(\s*project\s*[,)]/;

  it('no file under apps/server/src outside projects/visible.ts selects from project', () => {
    const offenders = sourceFiles(SRC)
      .map((file) => relative(SRC, file))
      .filter((file) => file !== 'projects/visible.ts' && !READERS_OF_THE_PROJECT_TABLE.has(file))
      .filter((file) => READS.test(readFileSync(join(SRC, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('no file reads a raw `from project` or `join project` either', () => {
    const offenders = sourceFiles(SRC)
      .map((file) => relative(SRC, file))
      .filter((file) => file !== 'projects/visible.ts')
      .filter((file) =>
        /\b(?:from|join)\s+"?project"?\b(?!_)/i.test(readFileSync(join(SRC, file), 'utf8')),
      );
    expect(offenders).toEqual([]);
  });

  it('no file reads the table through a sql template or the relational query API', () => {
    const offenders = sourceFiles(SRC)
      .map((file) => relative(SRC, file))
      .filter((file) => file !== 'projects/visible.ts')
      .filter((file) => {
        const text = readFileSync(join(SRC, file), 'utf8');
        return (
          /\b(?:from|join)\s+\$\{\s*project\s*\}/.test(text) || /\.query\.project\b/.test(text)
        );
      });
    expect(offenders).toEqual([]);
  });

  it('the exception list only names files that still read the table', () => {
    for (const file of READERS_OF_THE_PROJECT_TABLE) {
      expect(READS.test(readFileSync(join(SRC, file), 'utf8')), file).toBe(true);
    }
  });
});

describe.skipIf(!databaseUrl)('visibleProjectIds', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const make = async (name: string, teamIds: string[]) => {
      const [row] = await db.orm
        .insert(project)
        .values({ workspaceId: f.workspaceId, name, createdBy: f.members.owner.id })
        .returning({ id: project.id });
      if (!row) throw new Error('project insert returned no row');
      await db.orm
        .insert(projectTeam)
        .values(
          teamIds.map((teamId) => ({ workspaceId: f.workspaceId, projectId: row.id, teamId })),
        );
      return row.id;
    };
    const ids = {
      pub: await make('public', [f.teams.eng.id]),
      priv: await make('private only', [f.teams.ops.id]),
      mixed: await make('mixed', [f.teams.eng.id, f.teams.ops.id]),
    };
    return { db, f, ids };
  }

  const WHO: Who[] = ['owner', 'admin', 'member', 'guest', 'outsider'];

  it('selects exactly the projects with at least one visible team, for every role', async () => {
    const { db, f, ids } = await world();
    const teams: Record<string, TeamAccess[]> = {
      [ids.pub]: [{ id: f.teams.eng.id, workspaceId: f.workspaceId, private: false }],
      [ids.priv]: [{ id: f.teams.ops.id, workspaceId: f.workspaceId, private: true }],
      [ids.mixed]: [
        { id: f.teams.eng.id, workspaceId: f.workspaceId, private: false },
        { id: f.teams.ops.id, workspaceId: f.workspaceId, private: true },
      ],
    };
    for (const who of WHO) {
      const actor = await actorOf(db, f, who);
      const rows = await db.orm
        .select({ id: project.id })
        .from(project)
        .where(
          and(
            eq(project.workspaceId, f.workspaceId),
            inArray(project.id, visibleProjectIds(actor)),
          ),
        );
      const expected = Object.entries(teams)
        .filter(([, list]) => canSeeProject(actor, list))
        .map(([id]) => id)
        .sort();
      expect(rows.map((row) => row.id).sort(), who).toEqual(expected);
    }
  });

  it('the admin who is not in the private team sees the public and the mixed project, not the private one', async () => {
    const { db, f, ids } = await world();
    const admin = await actorOf(db, f, 'admin');
    const seen = await db.orm
      .select({ id: project.id })
      .from(project)
      .where(inArray(project.id, visibleProjectIds(admin)));
    expect(seen.map((row) => row.id).sort()).toEqual([ids.pub, ids.mixed].sort());
  });

  it('a person with no team sees no private project and an empty actor sees nothing', async () => {
    const { db, f } = await world();
    const nobody = {
      workspaceId: f.workspaceId,
      memberId: f.members.guest.id,
      role: 'guest' as const,
      teamIds: new Set<string>(),
    };
    const rows = await db.orm
      .select({ n: sql<number>`count(*)::int` })
      .from(project)
      .where(inArray(project.id, visibleProjectIds(nobody)));
    expect(rows[0]?.n).toBe(0);
  });

  it('another workspace sees none of them', async () => {
    const { db, f } = await world();
    const other = await createWorkspaceFixture(db.orm);
    const actor = await actorOf(db, other, 'owner');
    const rows = await db.orm
      .select({ n: sql<number>`count(*)::int` })
      .from(project)
      .where(
        and(eq(project.workspaceId, f.workspaceId), inArray(project.id, visibleProjectIds(actor))),
      );
    expect(rows[0]?.n).toBe(0);
  });

  it('agrees with the check an issue makes on its project (usableProject), for every role and project', async () => {
    const { db, f, ids } = await world();
    for (const who of WHO) {
      const actor = await actorOf(db, f, who);
      for (const [label, projectId] of Object.entries(ids)) {
        const visible = (await loadVisibleProject(db.orm, actor, projectId)) !== null;
        const [inFragment] = await db.orm
          .select({ id: project.id })
          .from(project)
          .where(and(eq(project.id, projectId), inArray(project.id, visibleProjectIds(actor))));
        expect(inFragment !== undefined, `${who} ${label}: fragment`).toBe(visible);
        const verdict = await db.orm.transaction((tx) =>
          usableProject(tx, actor, f.teams.eng.id, projectId),
        );
        const hiddenAnswer = !verdict.ok && verdict.code === 'invalid_reference';
        expect(hiddenAnswer, `${who} ${label}: usableProject says hidden`).toBe(!visible);
      }
    }
  });
});
