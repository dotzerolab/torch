import {
  comment,
  embeddedFile,
  externalRef,
  importNote,
  issue,
  issueActivity,
  issueLabel,
  issueLink,
  issueRelation,
  issueSubscriber,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createIssue } from '../../issues/create-issue.ts';
import { searchIssues } from '../../search/service.ts';
import { actorOf } from '../../test/issue-helpers.ts';
import { importWorld, type World } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { embedIds } from './files.ts';
import { writePhase } from './phase.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('writing issues, relations and comments (Postgres)', () => {
  const database = useSharedDatabase();

  async function written(prepare?: (world: World) => Promise<void>) {
    const world = await importWorld(database());
    await prepare?.(world);
    await world.run(writePhase);
    return world;
  }

  const issueOf = async (world: World, external: string) => {
    const [row] = await world.db.orm
      .select()
      .from(issue)
      .where(eq(issue.id, world.id('issue', external)));
    if (!row) throw new Error(`no issue ${external}`);
    return row;
  };

  it('ENG-1 stays ENG-1, created by and on as in Linear', async () => {
    const world = await written();
    const { orm } = world.db;
    const one = await issueOf(world, 'iss-eng-1');
    expect(one).toMatchObject({
      teamId: world.id('team', 'team-eng'),
      number: 1,
      title: 'Outline the harvest board',
      creatorId: world.id('user', 'usr-ben'),
      assigneeId: world.id('user', 'usr-ada'),
      estimate: 8,
      priority: 0,
      stateId: world.id('state', 'st-eng-done'),
      cycleId: world.id('cycle', 'cyc-eng-1'),
      projectId: world.id('project', 'prj-atlas'),
      projectMilestoneId: world.id('milestone', 'ms-atlas-1'),
    });
    expect(one.createdAt.toISOString()).toBe('2025-03-08T09:00:00.000Z');
    expect(one.completedAt?.toISOString()).toBe('2025-03-23T09:00:00.000Z');
    expect(one.updatedAt.toISOString()).toBe('2025-03-11T09:00:00.000Z');
    // Labels, subscribers and one line of history that says where it came from.
    const labels = await orm.select().from(issueLabel).where(eq(issueLabel.issueId, one.id));
    expect(labels.map((l) => l.labelId).sort()).toEqual(
      [world.id('label', 'lbl-front'), world.id('label', 'lbl-area-web')].sort(),
    );
    expect(labels.every((l) => l.teamId === one.teamId)).toBe(true);
    const subscribers = await orm
      .select()
      .from(issueSubscriber)
      .where(eq(issueSubscriber.issueId, one.id));
    expect(subscribers.map((s) => s.memberId)).toEqual([world.id('user', 'usr-ben')]);
    const history = await orm.select().from(issueActivity).where(eq(issueActivity.issueId, one.id));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ type: 'issue.imported', client: 'import', actorId: null });
    expect(history[0]?.toValue).toMatchObject({ source: 'Linear', identifier: 'ENG-1' });
    // Work with no author: the "Linear" member, the name in the first line of the text.
    const bot = await issueOf(world, 'iss-eng-10');
    expect(bot.creatorId).toBe(world.id('service_member', 'linear:author'));
    expect(bot.description.startsWith('*Form Hook, in Linear:*')).toBe(true);
    // 37 came over; the ones of the nine-letter key did not.
    const here = await orm.select().from(issue).where(eq(issue.workspaceId, world.workspaceId));
    expect(
      here.filter(
        (i) =>
          i.teamId !== world.staged.run.fixture.teams.eng.id &&
          i.teamId !== world.staged.run.fixture.teams.ops.id,
      ),
    ).toHaveLength(37);
  }, 120_000);

  it('after the hold ends the next issue is the highest number plus one', async () => {
    const world = await written();
    const { db } = world;
    const counters = Object.fromEntries(
      (
        await db.orm
          .select({ key: team.key, n: team.issueCounter })
          .from(team)
          .where(and(eq(team.workspaceId, world.workspaceId), eq(team.movingFrom, 'linear')))
      ).map((t) => [t.key, t.n]),
    );
    // ENG has 22; OPS has 8 and an engineering issue was once OPS-9; LAB 3; OLD 4.
    expect(counters).toEqual({ ENG: 22, OPS: 9, LAB: 3, OLD: 4 });

    // The hold ends and the owner works in the team: the number after the highest one.
    const fixture = world.staged.run.fixture;
    const engId = world.id('team', 'team-eng');
    await db.orm.update(team).set({ movingFrom: null, private: false }).where(eq(team.id, engId));
    await db.orm.insert(teamMember).values({
      workspaceId: world.workspaceId,
      teamId: engId,
      memberId: fixture.members.owner.id,
    });
    const created = await createIssue(db.orm, await actorOf(db, fixture, 'owner'), {
      teamId: engId,
      title: 'The next one',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.body.issue.number).toBe(23);
  }, 120_000);

  it('the 6-level tree', async () => {
    const world = await written();
    const chain = ['iss-eng-6', 'iss-eng-5', 'iss-eng-4', 'iss-eng-3', 'iss-eng-2', 'iss-eng-1'];
    for (let i = 0; i < chain.length; i++) {
      const row = await issueOf(world, chain[i] as string);
      expect(row.parentId, chain[i]).toBe(
        i === chain.length - 1 ? null : world.id('issue', chain[i + 1] as string),
      );
    }
    // A parent in another team is a parent all the same.
    expect((await issueOf(world, 'iss-ops-3')).parentId).toBe(world.id('issue', 'iss-eng-1'));
  }, 120_000);

  it('threads, resolved, reactions', async () => {
    const world = await written();
    const { orm } = world.db;
    const reply = await orm
      .select()
      .from(comment)
      .where(eq(comment.id, world.id('comment', 'cmt-0-reply')));
    expect(reply[0]).toMatchObject({
      parentId: world.id('comment', 'cmt-0-root'),
      authorId: world.id('user', 'usr-ben'),
      body: 'Reply to comment 0.',
    });
    const resolved = await orm
      .select()
      .from(comment)
      .where(eq(comment.id, world.id('comment', 'cmt-resolved')));
    expect(resolved[0]?.resolvedAt?.toISOString()).toBe('2025-03-25T09:00:00.000Z');
    expect(resolved[0]?.resolvedBy).toBe(world.id('user', 'usr-ada'));
    const reacted = await orm
      .select()
      .from(comment)
      .where(eq(comment.id, world.id('comment', 'cmt-reactions')));
    const reactions = reacted[0]?.reactions ?? {};
    expect(Object.keys(reactions).sort()).toEqual(['🎉', '👍']);
    expect(reactions['👍']).toEqual([world.id('user', 'usr-ada')]);
    expect(
      (await orm.select().from(comment).where(eq(comment.workspaceId, world.workspaceId))).length,
    ).toBe(50);
  }, 120_000);

  it('relations and links come over once each', async () => {
    const world = await written();
    const { orm } = world.db;
    expect(
      (
        await orm
          .select()
          .from(issueRelation)
          .where(eq(issueRelation.workspaceId, world.workspaceId))
      ).length,
    ).toBe(6);
    expect(
      (await orm.select().from(issueLink).where(eq(issueLink.workspaceId, world.workspaceId)))
        .length,
    ).toBe(6);
  }, 120_000);

  it('a loop of parents is broken and noted', async () => {
    const world = await written(async (w) => {
      // In the staged copy ENG-1 now has ENG-6 as its parent, and ENG-6 has ENG-5 as before: a loop of six.
      await w.db.orm.execute(
        sql`update import_item set payload = payload || jsonb_build_object('parent', jsonb_build_object('id', 'iss-eng-6')) where run_id = ${w.runId}::uuid and kind = 'issue' and external_id = 'iss-eng-1'`,
      );
    });
    const { orm } = world.db;
    const rows = await orm
      .select({ id: issue.id, parentId: issue.parentId })
      .from(issue)
      .where(
        inArray(
          issue.id,
          ['iss-eng-1', 'iss-eng-2', 'iss-eng-3', 'iss-eng-4', 'iss-eng-5', 'iss-eng-6'].map((e) =>
            world.id('issue', e),
          ),
        ),
      );
    // No row is its own ancestor: following the parents from any of them ends.
    const parent = new Map(rows.map((r) => [r.id, r.parentId]));
    for (const start of parent.keys()) {
      const seen = new Set<string>();
      for (let at: string | null | undefined = start; at; at = parent.get(at)) {
        expect(seen.has(at)).toBe(false);
        seen.add(at);
      }
    }
    expect(rows.filter((r) => r.parentId === null)).toHaveLength(1);
    const notes = await world.context().then((ctx) =>
      orm
        .select()
        .from(importNote)
        .where(and(eq(importNote.runId, ctx.run.id), eq(importNote.code, 'reference_skipped'))),
    );
    expect(notes.some((n) => n.data.field === 'parent' && n.data.loop === true)).toBe(true);
  }, 120_000);

  it('search finds an imported issue', async () => {
    const world = await written();
    const { db } = world;
    const fixture = world.staged.run.fixture;
    const engId = world.id('team', 'team-eng');
    // The team is seen only once somebody is in it: stand in for publishing.
    await db.orm.update(team).set({ private: false }).where(eq(team.id, engId));
    await db.orm.insert(teamMember).values({
      workspaceId: world.workspaceId,
      teamId: engId,
      memberId: fixture.members.owner.id,
    });
    const found = await searchIssues(db.orm, await actorOf(db, fixture, 'owner'), {
      q: 'harvest board',
      includeArchived: false,
      limit: 10,
    });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.value.hits.map((h) => h.identifier)).toContain('ENG-1');
  }, 120_000);

  it('every text file reference has a row, and every row is waiting', async () => {
    const world = await written();
    const { orm } = world.db;
    const issues = await orm
      .select({ id: issue.id, text: issue.description })
      .from(issue)
      .where(and(eq(issue.workspaceId, world.workspaceId), like(issue.description, '%embed:%')));
    const comments = await orm
      .select({ id: comment.issueId, text: comment.body })
      .from(comment)
      .where(and(eq(comment.workspaceId, world.workspaceId), like(comment.body, '%embed:%')));
    const referenced = new Set([...issues, ...comments].flatMap((r) => embedIds(r.text)));
    expect(referenced.size).toBeGreaterThanOrEqual(6);
    const rows = await orm
      .select()
      .from(embeddedFile)
      .where(eq(embeddedFile.workspaceId, world.workspaceId));
    const have = new Map(rows.map((r) => [r.id, r]));
    for (const id of referenced) expect(have.get(id)?.status, id).toBe('pending');
    // The files of an issue's comments belong to the issue.
    for (const r of comments) {
      for (const id of embedIds(r.text)) expect(have.get(id)?.ownerId).toBe(r.id);
    }
  }, 120_000);

  it('every object has a reference with its base, sets included', async () => {
    const world = await written();
    const refs = await world.db.orm
      .select()
      .from(externalRef)
      .where(
        and(eq(externalRef.workspaceId, world.workspaceId), eq(externalRef.subjectType, 'issue')),
      );
    expect(refs).toHaveLength(37);
    const first = refs.find((r) => r.subjectId === world.id('issue', 'iss-eng-1'));
    expect(first?.externalId).toBe('iss-eng-1');
    expect(first?.url).toBe('https://example.test/orchard/issue/ENG-1');
    expect(first?.base).toMatchObject({
      labels: [world.id('label', 'lbl-area-web'), world.id('label', 'lbl-front')].sort(),
      subscribers: [world.id('user', 'usr-ben')],
    });
    expect(Object.keys(first?.base ?? {})).toEqual(
      expect.arrayContaining(['title', 'description', 'state', 'place', 'parentId']),
    );
    for (const type of ['comment', 'relation', 'link']) {
      const n = await world.db.orm
        .select()
        .from(externalRef)
        .where(
          and(eq(externalRef.workspaceId, world.workspaceId), eq(externalRef.subjectType, type)),
        );
      expect(n.length, type).toBeGreaterThan(0);
    }
  }, 120_000);
});
