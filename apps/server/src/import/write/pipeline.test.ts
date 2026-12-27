// A whole import through the real runner: the six steps in order against the stand-in of the source, a second run of the
// same objects, and a third after a change here and one there. What must hold at the end of each: the teams are published,
// nobody was mailed or notified, the key is gone, and a text too long for its place has its file, whose name is the hash of
// the text the file step composes again after publishing (a hash that no longer matched would lose the rest silently).
import { externalRef, issue, team } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIssue } from '../../issues/create-issue.ts';
import { actorOf } from '../../test/issue-helpers.ts';
import { startWholeSource, type WholeSource, wholeImport } from '../../test/linear/whole-run.ts';
import { ALL_TEAMS, writeFingerprint } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { createImportService } from '../runs/service.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('a whole import through the runner (Postgres)', () => {
  const database = useSharedDatabase();
  let source: WholeSource;

  beforeAll(async () => {
    source = await startWholeSource();
  });
  afterAll(async () => {
    await source.fake.stop();
  });

  it('teams published, nothing sent, the key gone, a cut text with its file, in the first run, the second and the third', async () => {
    const db = database();
    const { orm, w, fixture, storage, told, importOnce, sent, afterRun, cutText } =
      await wholeImport(db, source, ALL_TEAMS);
    const { fake, http, secrets } = source;
    // ---- the first import
    const first = await importOnce();
    await afterRun(first);
    const teams = await orm
      .select({ id: team.id, key: team.key, movingFrom: team.movingFrom })
      .from(team)
      .where(and(eq(team.workspaceId, w), eq(team.movingFrom, 'linear')));
    expect(teams.map((t) => t.key).sort()).toEqual(['ENG', 'LAB', 'OLD', 'OPS']);
    const marks = await orm
      .select({ base: externalRef.base })
      .from(externalRef)
      .where(and(eq(externalRef.workspaceId, w), eq(externalRef.subjectType, 'team')));
    expect(marks.every((m) => m.base && !('unpublished' in m.base))).toBe(true);
    expect(told.length).toBeGreaterThan(0);
    expect(await sent()).toEqual({ mails: 0, notifications: 0, eventTypes: ['import.completed'] });
    const firstFiles = await cutText();
    expect(firstFiles[0]?.fileName).toBeTruthy();

    // ---- the second: the same objects, nothing changed at either end
    const before = await writeFingerprint(orm);
    const second = await importOnce();
    await afterRun(second);
    const after = await writeFingerprint(orm);
    expect(Object.keys(after).filter((t) => after[t] !== before[t])).toEqual([]);
    expect(await sent()).toEqual({ mails: 0, notifications: 0, eventTypes: ['import.completed'] });
    expect((await cutText()).map((r) => r.id)).toEqual(firstFiles.map((r) => r.id));

    // ---- the third: a title changed here, a title and the long comment changed there
    const here = await orm
      .select({ id: issue.id })
      .from(issue)
      .where(and(eq(issue.workspaceId, w), eq(issue.title, 'Outline the harvest board')));
    await orm
      .update(issue)
      .set({ title: 'Retitled here' })
      .where(eq(issue.id, here[0]?.id as string));
    const longComment = fake.world.comments.find((c) => c.id === 'cmt-long');
    if (!longComment) throw new Error('no long comment in the world');
    longComment.body = `${'new '.repeat(7_000)}`;
    const there = fake.world.issues.find((i) => i.title === 'Cache the picking list');
    if (!there) throw new Error('no such issue in the world');
    there.title = 'Retitled there';
    const third = await importOnce();
    await afterRun(third);
    expect(await sent()).toEqual({ mails: 0, notifications: 0, eventTypes: ['import.completed'] });
    const [kept] = await orm
      .select({ t: issue.title })
      .from(issue)
      .where(eq(issue.id, here[0]?.id as string));
    expect(kept?.t).toBe('Retitled here');
    const [taken] = await orm
      .select({ t: issue.title })
      .from(issue)
      .where(and(eq(issue.workspaceId, w), eq(issue.title, 'Retitled there')));
    expect(taken).toBeDefined();
    // The text that was cut changed: its new file is there, with the hash of the text now, and the old one is gone.
    const thirdFiles = await cutText();
    expect(thirdFiles.map((r) => r.sourceKey)).not.toEqual(firstFiles.map((r) => r.sourceKey));
    const stored = new TextDecoder().decode(
      await storage.readStart(thirdFiles[0]?.storageKey as string, 1_000_000),
    );
    expect(stored).toContain('new '.repeat(1_000));

    // ---- the end of the move: a team the writer made is finished like any other
    const service = createImportService({ orm, secrets, accessBus: undefined, http });
    const owner = await actorOf(db, fixture, 'owner');
    const eng = teams.find((t) => t.key === 'ENG') as (typeof teams)[number];
    const finished = await service.finishMove(owner, { teamIds: [eng.id] });
    expect(finished.ok).toBe(true);
    const created = await createIssue(orm, owner, { teamId: eng.id, title: 'After the move' });
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.body.issue.number).toBe(23);
  }, 600_000);
});
