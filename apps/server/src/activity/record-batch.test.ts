// `recordIssueUpdates` writes, for many issues at once, exactly the rows `recordIssueChange` writes for one.
import { event, type IssueRow, issue, issueActivity } from '@torch/shared/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { recordIssueChange, recordIssueUpdates, type SystemActor } from './record.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.warn('[activity/record-batch.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('recordIssueUpdates', () => {
  const getDb = useSharedDatabase();

  it('writes the same activity rows and events as recordIssueChange, per issue and in order', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    // Two issues that look the same before the change, so the rows can be compared.
    const same = { title: 'Same title', priority: 1 };
    const [a, b] = (
      await Promise.all(
        (f.issues.eng as IssueRow[])
          .slice(0, 2)
          .map((row) => db.orm.update(issue).set(same).where(eq(issue.id, row.id)).returning()),
      )
    ).map((rows) => rows[0]) as [IssueRow, IssueRow];
    const actor: SystemActor = { workspaceId: f.workspaceId, memberId: null, client: 'system' };
    const change = { title: 'Renamed', priority: 2 };
    const [afterA] = await db.orm.update(issue).set(change).where(eq(issue.id, a.id)).returning();
    const [afterB] = await db.orm.update(issue).set(change).where(eq(issue.id, b.id)).returning();
    if (!afterA || !afterB) throw new Error('update returned no row');

    await db.orm.transaction((tx) =>
      recordIssueChange(tx, actor, { kind: 'updated', before: a, after: afterA }),
    );
    await db.orm.transaction((tx) => recordIssueUpdates(tx, actor, [{ before: b, after: afterB }]));

    const rowsOf = async (id: string) => ({
      activity: (
        await db.orm
          .select()
          .from(issueActivity)
          .where(eq(issueActivity.issueId, id))
          .orderBy(asc(issueActivity.field))
      ).map(({ id: _id, issueId: _issue, createdAt: _at, ...rest }) => rest),
      events: (
        await db.orm
          .select()
          .from(event)
          .where(and(eq(event.workspaceId, f.workspaceId), eq(event.subjectId, id)))
          .orderBy(asc(event.type))
      ).map(
        ({ id: _id, subjectId: _subject, occurredAt: _at, seq: _s, ord: _o, data, ...rest }) => ({
          ...rest,
          data: JSON.parse(JSON.stringify(data).replaceAll(a.id, 'X').replaceAll(b.id, 'X')),
        }),
      ),
    });
    const one = await rowsOf(a.id);
    const many = await rowsOf(b.id);
    expect(many.activity.length).toBeGreaterThan(0);
    // The issues differ in number, so compare the shapes with the identifier taken out.
    const strip = (rows: Awaited<ReturnType<typeof rowsOf>>) =>
      JSON.parse(
        JSON.stringify(rows)
          .replaceAll(`${f.teams.eng.key}-${a.number}`, 'ID')
          .replaceAll(`${f.teams.eng.key}-${b.number}`, 'ID')
          .replace(new RegExp(`"number":(${a.number}|${b.number})`, 'g'), '"number":0'),
      );
    expect(strip(many)).toEqual(strip(one));
  });

  it('does nothing for an empty list, and writes nothing for a pair that differs in no tracked field', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const [a] = f.issues.eng as [IssueRow];
    const actor: SystemActor = { workspaceId: f.workspaceId, memberId: null, client: 'system' };
    await db.orm.transaction((tx) => recordIssueUpdates(tx, actor, []));
    await db.orm.transaction((tx) => recordIssueUpdates(tx, actor, [{ before: a, after: a }]));
    const rows = await db.orm
      .select()
      .from(issueActivity)
      .where(inArray(issueActivity.issueId, [a.id]));
    expect(rows).toEqual([]);
  });

  it('refuses an issue of another workspace', async () => {
    const db = getDb();
    const mine = await createWorkspaceFixture(db.orm);
    const other = await createWorkspaceFixture(db.orm);
    const [foreign] = other.issues.eng as [IssueRow];
    const actor: SystemActor = { workspaceId: mine.workspaceId, memberId: null, client: 'system' };
    await expect(
      db.orm.transaction((tx) =>
        recordIssueUpdates(tx, actor, [{ before: foreign, after: { ...foreign, title: 'Taken' } }]),
      ),
    ).rejects.toThrow('not found in the actor workspace');
  });
});
