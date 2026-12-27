import { randomUUID } from 'node:crypto';
import {
  attachment,
  comment,
  embeddedFile,
  externalRef,
  handoff,
  importItem,
  importNote,
  issue,
  issueActivity,
  issueLabel,
  issueLink,
  issueRelation,
  issueSubscriber,
  issueTemplate,
  projectMilestone,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import type { ImportOptions } from '@torch/shared/import-access';
import { and, eq, or, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { addMember } from '../../test/fixtures.ts';
import {
  dropStaged,
  importWorld,
  patchStaged,
  type World,
  writeFingerprint,
} from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { spyOnPool } from '../../test/statement-spy.ts';
import { fingerprint } from '../merge.ts';
import type { PhaseContext } from '../phase.ts';
import { createWritePhase, writePhase } from './phase.ts';
import { publishPhase } from './publish.ts';

const databaseUrl = process.env.DATABASE_URL;
const POLICIES = ['keep_local', 'take_source'] as const;

describe.skipIf(!databaseUrl)('the second run (Postgres)', () => {
  const database = useSharedDatabase();

  /** The world written once; `before` changes what was staged before that first run. */
  async function firstRun(before?: (w: World) => Promise<void>) {
    const world = await importWorld(database());
    await before?.(world);
    await world.run(writePhase);
    return world;
  }

  /** A second run on a copy of what the first staged: `source` changes what the source says now. */
  async function secondRun(
    world: World,
    policy: ImportOptions['conflicts'],
    source: (runId: string) => Promise<void> = async () => {},
    options: Partial<ImportOptions> = {},
    over: Partial<PhaseContext> = {},
  ) {
    const opts = { ...world.options, ...options, conflicts: policy };
    const runId = await world.again('import', opts);
    await source(runId);
    await world.run(writePhase, over, runId, opts);
    return runId;
  }

  const row = async (world: World, ext: string) => {
    const [r] = await world.db.orm
      .select()
      .from(issue)
      .where(eq(issue.id, world.id('issue', ext)));
    if (!r) throw new Error(`no issue ${ext}`);
    return r;
  };
  const notes = (world: World, runId: string, code: string) =>
    world.db.orm
      .select()
      .from(importNote)
      .where(and(eq(importNote.runId, runId), eq(importNote.code, code)));

  it('nothing changed: no table outside the import tables and the audit log is written', async () => {
    const world = await firstRun();
    const before = await writeFingerprint(world.db.orm);
    await secondRun(world, 'keep_local');
    expect(await writeFingerprint(world.db.orm)).toEqual(before);
    await secondRun(world, 'take_source');
    expect(await writeFingerprint(world.db.orm)).toEqual(before);
  }, 180_000);

  for (const policy of POLICIES) {
    it(`what was typed here and what changed there, under ${policy}`, async () => {
      const world = await firstRun();
      const { orm } = world.db;
      const id = world.id.bind(world);
      // Edits made here after the first run.
      await orm
        .update(issue)
        .set({ title: 'Mine' })
        .where(eq(issue.id, id('issue', 'iss-eng-2')));
      await orm
        .update(issue)
        .set({ description: 'Typed here only' })
        .where(eq(issue.id, id('issue', 'iss-eng-3')));
      await orm
        .delete(issueLabel)
        .where(
          and(
            eq(issueLabel.issueId, id('issue', 'iss-eng-1')),
            eq(issueLabel.labelId, id('label', 'lbl-front')),
          ),
        );
      await orm
        .update(comment)
        .set({ body: 'Edited here' })
        .where(eq(comment.id, id('comment', 'cmt-0-root')));
      const archivedHere = new Date('2025-06-01T00:00:00.000Z');
      await orm
        .update(issue)
        .set({ archivedAt: archivedHere })
        .where(eq(issue.id, id('issue', 'iss-eng-11')));

      const runId = await secondRun(world, policy, async (run) => {
        await patchStaged(orm, run, 'issue', 'iss-eng-2', { title: 'Theirs' });
        await patchStaged(orm, run, 'issue', 'iss-eng-4', { state: { id: 'st-eng-review' } });
      });

      // Changed in both, differently: what is here stays under keep_local, the source's wins under take_source.
      expect((await row(world, 'iss-eng-2')).title).toBe(
        policy === 'keep_local' ? 'Mine' : 'Theirs',
      );
      const conflicts = await notes(world, runId, 'conflict');
      const titles = conflicts.filter((n) => n.data.field === 'title' && n.identifier === 'ENG-2');
      expect(titles).toHaveLength(1);
      expect(titles[0]?.data).toMatchObject({ here: 'Mine', source: 'Theirs' });
      // Typed here only: stays, and it is no conflict.
      expect((await row(world, 'iss-eng-3')).description).toBe('Typed here only');
      expect(conflicts.some((n) => n.identifier === 'ENG-3')).toBe(false);
      // Changed there only: taken.
      expect((await row(world, 'iss-eng-4')).stateId).toBe(id('state', 'st-eng-review'));
      // A label removed here and still there: stays removed.
      const labels = await orm
        .select()
        .from(issueLabel)
        .where(eq(issueLabel.issueId, id('issue', 'iss-eng-1')));
      expect(labels.map((l) => l.labelId)).toEqual([id('label', 'lbl-area-web')]);
      // A comment edited here, and an issue archived here: both stay.
      const edited = await orm
        .select()
        .from(comment)
        .where(eq(comment.id, id('comment', 'cmt-0-root')));
      expect(edited[0]?.body).toBe('Edited here');
      expect((await row(world, 'iss-eng-11')).archivedAt?.toISOString()).toBe(
        archivedHere.toISOString(),
      );
      // The history says which issues the run changed, and how.
      const changed = await orm
        .select()
        .from(issueActivity)
        .where(
          and(
            eq(issueActivity.workspaceId, world.workspaceId),
            eq(issueActivity.type, 'issue.import_updated'),
          ),
        );
      expect(changed.map((c) => c.issueId).sort()).toEqual(
        (policy === 'take_source'
          ? [id('issue', 'iss-eng-2'), id('issue', 'iss-eng-4')]
          : [id('issue', 'iss-eng-4')]
        ).sort(),
      );
    }, 180_000);
  }

  it('both changed to the same value: only the fingerprint moves', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    await orm
      .update(issue)
      .set({ title: 'The same on both sides' })
      .where(eq(issue.id, world.id('issue', 'iss-eng-2')));
    const before = await orm.execute<{ x: string }>(
      sql`select xmin::text as x from issue where id = ${world.id('issue', 'iss-eng-2')}`,
    );
    await secondRun(world, 'keep_local', (run) =>
      patchStaged(orm, run, 'issue', 'iss-eng-2', { title: 'The same on both sides' }),
    );
    const after = await orm.execute<{ x: string }>(
      sql`select xmin::text as x from issue where id = ${world.id('issue', 'iss-eng-2')}`,
    );
    expect(after.rows[0]?.x).toBe(before.rows[0]?.x);
    const [ref] = await orm
      .select()
      .from(externalRef)
      .where(eq(externalRef.subjectId, world.id('issue', 'iss-eng-2')));
    expect(ref?.base).toMatchObject({ title: fingerprint('The same on both sides') });
  }, 180_000);

  it('an edit made here while the batch waits for the lock is kept', async () => {
    const world = await firstRun();
    const { db } = world;
    const target = world.id('issue', 'iss-eng-3');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Somebody is editing the issue: their transaction holds its row.
    const editor = db.orm.transaction(async (tx) => {
      await tx
        .select({ id: issue.id })
        .from(issue)
        .where(eq(issue.id, target))
        .for('no key update');
      locked();
      await gate;
      await tx
        .update(issue)
        .set({ title: 'Edited while the import waited' })
        .where(eq(issue.id, target));
    });
    await holding;
    const opts = { ...world.options };
    const runId = await world.again('import', opts);
    // The source changed the title too, so that taking it would show.
    await patchStaged(db.orm, runId, 'issue', 'iss-eng-3', { title: 'From the source' });
    const running = world.run(writePhase, {}, runId, opts);
    // Wait until the batch is queued behind the editor, then let the editor finish.
    for (let i = 0; i < 100; i++) {
      const waiting = await db.orm.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      );
      if ((waiting.rows[0]?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    release();
    await editor;
    await running;
    // The source's change met an edit that was not in the plan: both changed, what is here stays.
    expect((await row(world, 'iss-eng-3')).title).toBe('Edited while the import waited');
  }, 180_000);

  it('ENG-5 moved to OPS-12: comments, labels, relations and files follow, texts name OPS-12', async () => {
    const world = await firstRun(async (w) => {
      await patchStaged(w.db.orm, w.runId, 'issue', 'iss-eng-5', { labelIds: ['lbl-bug'] });
      await patchStaged(w.db.orm, w.runId, 'issue', 'iss-eng-6', {
        description: 'See https://linear.app/orchard/issue/ENG-5/expire-the-cache for the cache.',
      });
    });
    const { orm } = world.db;
    const five = world.id('issue', 'iss-eng-5');
    expect((await row(world, 'iss-eng-6')).description).toContain('ENG-5');
    const files = await orm.select().from(embeddedFile).where(eq(embeddedFile.ownerId, five));
    const ops = world.id('team', 'team-ops');

    // People here put a label of ENG on it and moved it into another cycle of ENG: neither fits OPS.
    await orm.insert(issueLabel).values({
      workspaceId: world.workspaceId,
      teamId: world.id('team', 'team-eng'),
      issueId: five,
      labelId: world.id('label', 'lbl-front'),
    });
    await orm
      .update(issue)
      .set({ cycleId: world.id('cycle', 'cyc-eng-2') })
      .where(eq(issue.id, five));

    const runId = await secondRun(world, 'keep_local', (run) =>
      patchStaged(
        orm,
        run,
        'issue',
        'iss-eng-5',
        {
          identifier: 'OPS-12',
          number: 12,
          team: { id: 'team-ops' },
          state: { id: 'st-ops-todo' },
          previousIdentifiers: ['ENG-5'],
        },
        { teamExternalId: 'team-ops' },
      ),
    );

    expect(await row(world, 'iss-eng-5')).toMatchObject({
      teamId: ops,
      number: 12,
      stateId: world.id('state', 'st-ops-todo'),
    });
    // Everything that hangs on it moved with it, in one statement: no row is left behind in the old team.
    const teamOf = async (
      table: typeof issueLabel | typeof issueSubscriber | typeof issueActivity,
    ) => (await orm.select().from(table).where(eq(table.issueId, five))).map((r) => r.teamId);
    expect(new Set(await teamOf(issueLabel))).toEqual(new Set([ops]));
    expect((await teamOf(issueLabel)).length).toBe(1);
    // Whoever sees the new team no longer than the old one is not a subscriber any more; the rest sit in the new team.
    expect((await teamOf(issueSubscriber)).every((t) => t === ops)).toBe(true);
    expect(new Set(await teamOf(issueActivity))).toEqual(new Set([ops]));
    const comments = await orm.select().from(comment).where(eq(comment.issueId, five));
    expect(comments.length).toBeGreaterThanOrEqual(2);
    expect(comments.every((c) => c.teamId === ops)).toBe(true);
    const relations = await orm
      .select()
      .from(issueRelation)
      .where(sql`${issueRelation.issueId} = ${five} or ${issueRelation.relatedIssueId} = ${five}`);
    expect(relations.length).toBeGreaterThan(0);
    for (const r of relations) {
      expect(r.issueId === five ? r.teamId : r.relatedTeamId).toBe(ops);
    }
    expect(
      (await orm.select().from(embeddedFile).where(eq(embeddedFile.ownerId, five))).length,
    ).toBe(files.length);
    // The texts that named it now name its new identifier; the counters follow the numbers.
    const six = await row(world, 'iss-eng-6');
    expect(six.description).toContain('OPS-12');
    expect(six.description).not.toContain('ENG-5');
    const counters = Object.fromEntries(
      (
        await orm
          .select({ key: team.key, n: team.issueCounter })
          .from(team)
          .where(and(eq(team.workspaceId, world.workspaceId), eq(team.movingFrom, 'linear')))
      ).map((t) => [t.key, t.n]),
    );
    expect(counters.OPS).toBe(12);
    expect(counters.ENG).toBe(22);
    const moved = await orm
      .select()
      .from(issueActivity)
      .where(and(eq(issueActivity.issueId, five), eq(issueActivity.type, 'issue.import_updated')));
    expect(moved).toHaveLength(1);
    expect(((moved[0] as { toValue: unknown }).toValue as { fields: string[] }).fields).toContain(
      'place',
    );
    // The label of the old team went and the cycle was replaced; one line each says so (the state moved with the source's own change).
    const labelsNow = await orm.select().from(issueLabel).where(eq(issueLabel.issueId, five));
    expect(labelsNow.some((l) => l.labelId === world.id('label', 'lbl-front'))).toBe(false);
    const lines = await notes(world, runId, 'conflict');
    expect(lines.map((n) => n.data.field).sort()).toEqual(['cycleId', 'labels']);
    expect(lines.find((n) => n.data.field === 'labels')?.data.label).toBe('Frontend');
  }, 180_000);

  it('lines about different objects with no name of their own are all written', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    const links = await orm
      .select()
      .from(issueLink)
      .where(eq(issueLink.workspaceId, world.workspaceId));
    expect(links.length).toBeGreaterThan(2);
    await orm.delete(issueLink).where(eq(issueLink.workspaceId, world.workspaceId));
    const runId = await secondRun(world, 'keep_local');
    const lines = (await notes(world, runId, 'deleted_here')).filter((n) => n.kind === 'link');
    expect(lines).toHaveLength(links.length);
    expect(new Set(lines.map((n) => n.data.id)).size).toBe(links.length);
  }, 180_000);

  it('trashed and untouched: archived; trashed and edited here: listed', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    await orm
      .update(issue)
      .set({ title: 'Typed here' })
      .where(eq(issue.id, world.id('issue', 'iss-eng-8')));
    const trashedAt = '2025-05-01T00:00:00.000Z';
    const runId = await secondRun(world, 'keep_local', async (run) => {
      for (const ext of ['iss-eng-7', 'iss-eng-8'])
        await patchStaged(orm, run, 'issue', ext, { trashed: true, archivedAt: trashedAt });
    });
    expect((await row(world, 'iss-eng-7')).archivedAt).not.toBeNull();
    expect((await row(world, 'iss-eng-8')).archivedAt).toBeNull();
    const listed = await notes(world, runId, 'changed_here_gone_there');
    expect(listed.map((n) => n.identifier)).toEqual(['ENG-8']);
  }, 180_000);

  it('no longer returned and untouched: archived; edited here: listed; a comment gone there becomes a deleted comment', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    await orm
      .update(issue)
      .set({ title: 'Typed here' })
      .where(eq(issue.id, world.id('issue', 'iss-eng-10')));
    await orm
      .update(comment)
      .set({ body: 'Typed here too' })
      .where(eq(comment.id, world.id('comment', 'cmt-11-root')));
    const runId = await secondRun(world, 'keep_local', async (run) => {
      await dropStaged(orm, run, 'issue', ['iss-eng-9', 'iss-eng-10']);
      await dropStaged(orm, run, 'comment', ['cmt-10-root', 'cmt-11-root']);
    });
    expect((await row(world, 'iss-eng-9')).archivedAt).not.toBeNull();
    expect((await row(world, 'iss-eng-10')).archivedAt).toBeNull();
    const gone = await orm
      .select()
      .from(comment)
      .where(eq(comment.id, world.id('comment', 'cmt-10-root')));
    expect(gone[0]).toMatchObject({ body: '', reactions: {} });
    expect(gone[0]?.deletedAt).not.toBeNull();
    const kept = await orm
      .select()
      .from(comment)
      .where(eq(comment.id, world.id('comment', 'cmt-11-root')));
    expect(kept[0]).toMatchObject({ body: 'Typed here too', deletedAt: null });
    expect(
      (await notes(world, runId, 'changed_here_gone_there')).map((n) => n.kind).sort(),
    ).toEqual(['comment', 'issue']);
  }, 180_000);

  describe('comments the source no longer returns', () => {
    const commentOf = async (world: World, ext: string) => {
      const [c] = await world.db.orm
        .select()
        .from(comment)
        .where(eq(comment.id, world.id('comment', ext)));
      if (!c) throw new Error(`no comment ${ext}`);
      return c;
    };
    const externalOfIssue = async (world: World, issueId: string) => {
      const [r] = await world.db.orm
        .select({ e: externalRef.externalId })
        .from(externalRef)
        .where(and(eq(externalRef.subjectType, 'issue'), eq(externalRef.subjectId, issueId)));
      return (r as { e: string }).e;
    };

    it('the comments of an issue the source archived, and does not return, stay', async () => {
      const world = await firstRun();
      const { orm } = world.db;
      const issueId = (await commentOf(world, 'cmt-10-root')).issueId;
      const ext = await externalOfIssue(world, issueId);
      const runId = await secondRun(world, 'keep_local', async (run) => {
        await patchStaged(orm, run, 'issue', ext, { archivedAt: '2025-06-01T00:00:00.000Z' });
        await dropStaged(orm, run, 'comment', ['cmt-10-root']);
      });
      const kept = await commentOf(world, 'cmt-10-root');
      expect(kept.deletedAt).toBeNull();
      expect(kept.body).toContain('Root comment 10');
      expect(await notes(world, runId, 'changed_here_gone_there')).toEqual([]);
      // The same for an issue that sits in the source's trash.
      const trashedIssue = (await commentOf(world, 'cmt-9-root')).issueId;
      const trashedExt = await externalOfIssue(world, trashedIssue);
      await secondRun(world, 'keep_local', async (run) => {
        await patchStaged(orm, run, 'issue', trashedExt, { trashed: true });
        await dropStaged(orm, run, 'comment', ['cmt-9-root']);
      });
      expect((await commentOf(world, 'cmt-9-root')).deletedAt).toBeNull();
    }, 180_000);

    it('a comment gone from a live issue is still deleted here', async () => {
      const world = await firstRun();
      await secondRun(world, 'keep_local', (run) =>
        dropStaged(world.db.orm, run, 'comment', ['cmt-10-root']),
      );
      expect((await commentOf(world, 'cmt-10-root')).deletedAt).not.toBeNull();
    }, 180_000);

    it('the brake holds for comments: too many gone at once removes none and says so', async () => {
      const world = await firstRun();
      const { orm } = world.db;
      const ids = Array.from({ length: 6 }, (_, n) => `cmt-${n}-root`);
      const opts = { ...world.options };
      const runId = await world.again('import', opts);
      await dropStaged(orm, runId, 'comment', ids);
      await world.run(createWritePhase({ brake: { minimum: 3, fraction: 0.05 } }), {}, runId, opts);
      for (const id of ids) expect((await commentOf(world, id)).deletedAt, id).toBeNull();
      const lines = await notes(world, runId, 'missing_too_many');
      expect(lines.some((n) => n.kind === 'comment')).toBe(true);
    }, 180_000);

    it('a team the source returned fewer issues for than it holds loses nothing, and the lines say so', async () => {
      const world = await firstRun();
      const { orm } = world.db;
      const opts = { ...world.options };
      const runId = await world.again('import', opts);
      await dropStaged(orm, runId, 'issue', ['iss-eng-9']);
      await dropStaged(orm, runId, 'comment', ['cmt-10-root']);
      await orm.insert(importNote).values({
        workspaceId: world.workspaceId,
        runId,
        code: 'count_mismatch',
        severity: 'warning',
        kind: 'issue',
        teamExternalId: 'team-eng',
        identifier: 'ENG',
        data: { staged: 21, expected: 22 },
      });
      await world.run(writePhase, {}, runId, opts);
      expect((await row(world, 'iss-eng-9')).archivedAt).toBeNull();
      expect((await commentOf(world, 'cmt-10-root')).deletedAt).toBeNull();
      const lines = await notes(world, runId, 'missing_too_many');
      expect(lines.filter((n) => n.teamExternalId === 'team-eng').length).toBeGreaterThanOrEqual(1);
      expect(lines.some((n) => n.data.reason === 'count_mismatch')).toBe(true);
    }, 180_000);
  });

  it('a team that became private in the source is private here before anything of it is written', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    const lab = world.id('team', 'team-lab');
    // The owner published LAB: it is public here, and nothing says it was held.
    await orm.update(team).set({ private: false }).where(eq(team.id, lab));
    await orm
      .update(externalRef)
      .set({
        base: sql`(base - 'unpublished') || ${JSON.stringify({ private: fingerprint(false) })}::jsonb`,
      })
      .where(eq(externalRef.subjectId, lab));
    const changed: [string, 'all' | readonly string[]][] = [];
    const seen: { private: boolean; stage: string; changedBy: number }[] = [];
    const opts = { ...world.options };
    const runId = await world.again('import', opts);
    await patchStaged(orm, runId, 'team', 'team-lab', { visibility: 'private' });
    await patchStaged(orm, runId, 'issue', 'iss-lab-1', { title: 'Written after the team closed' });
    await world.run(
      createWritePhase({
        afterBatch: async ({ stage }) => {
          const [t] = await orm.select({ p: team.private }).from(team).where(eq(team.id, lab));
          seen.push({ private: t?.p ?? false, stage, changedBy: changed.length });
        },
      }),
      { accessBus: { accessChanged: (w, m) => void changed.push([w, m]) } },
      runId,
      opts,
    );
    // Closed with the team stage, ahead of states, labels, cycles and every issue; the bus was told after the commit.
    const afterTeams = seen.filter((x) => x.stage === 'team');
    expect(afterTeams.length).toBeGreaterThan(0);
    expect(afterTeams.every((x) => x.private && x.changedBy === 1)).toBe(true);
    expect(seen.filter((x) => x.stage !== 'people').every((x) => x.private)).toBe(true);
    expect(changed).toEqual([[world.workspaceId, 'all']]);
    // Opening is never done by the writer: a private team stays private when the source opens it.
    const again = await world.again('import', opts);
    await patchStaged(orm, again, 'team', 'team-lab', { visibility: 'public' });
    await world.run(writePhase, {}, again, opts);
    expect((await orm.select({ p: team.private }).from(team).where(eq(team.id, lab)))[0]?.p).toBe(
      true,
    );
  }, 180_000);

  describe('something hangs on the issue that no import brought', () => {
    const HANGING = ['comment', 'attachment', 'link', 'relation', 'sub-issue', 'handoff'] as const;
    // One issue for each kind of thing, and one nobody touched.
    const TARGETS = ['iss-eng-2', 'iss-eng-3', 'iss-eng-4', 'iss-eng-5', 'iss-eng-6', 'iss-eng-7'];
    const UNTOUCHED = 'iss-eng-9';

    async function hang(world: World, kind: (typeof HANGING)[number], ext: string) {
      const { orm } = world.db;
      const w = world.workspaceId;
      const owner = world.staged.run.fixture.members.owner.id;
      const teamId = world.id('team', 'team-eng');
      const issueId = world.id('issue', ext);
      const other = world.id('issue', 'iss-eng-12');
      if (kind === 'comment')
        await orm
          .insert(comment)
          .values({ workspaceId: w, teamId, issueId, authorId: owner, body: 'Typed here' });
      if (kind === 'attachment')
        await orm.insert(attachment).values({
          workspaceId: w,
          teamId,
          issueId,
          uploaderId: owner,
          fileName: 'x.png',
          contentType: 'image/png',
          sizeBytes: 3,
          storageKey: `test/${randomUUID()}`,
          status: 'ready',
          readyAt: new Date(),
        });
      if (kind === 'link')
        await orm.insert(issueLink).values({
          workspaceId: w,
          teamId,
          issueId,
          url: 'https://example.test/a',
          createdBy: owner,
        });
      if (kind === 'relation')
        await orm.insert(issueRelation).values({
          workspaceId: w,
          teamId,
          issueId,
          relatedTeamId: teamId,
          relatedIssueId: other,
          type: 'blocks',
          createdBy: owner,
        });
      if (kind === 'sub-issue') {
        const [parent] = await orm.select().from(issue).where(eq(issue.id, issueId));
        await orm.insert(issue).values({
          workspaceId: w,
          teamId,
          number: 900,
          title: 'A child made here',
          stateId: (parent as { stateId: string }).stateId,
          creatorId: owner,
          parentId: issueId,
        });
      }
      if (kind === 'handoff')
        await orm.insert(handoff).values({
          workspaceId: w,
          number: 1,
          senderId: owner,
          title: 'Look at this',
          body: 'b',
          issueId,
          releaseAt: new Date(),
        });
    }

    for (const how of ['missing', 'trashed'] as const) {
      it(`gone from the source (${how}): not archived, listed`, async () => {
        const world = await firstRun();
        for (const [i, kind] of HANGING.entries()) await hang(world, kind, TARGETS[i] as string);
        const all = [...TARGETS, UNTOUCHED];
        const runId = await secondRun(world, 'keep_local', async (run) => {
          if (how === 'missing') await dropStaged(world.db.orm, run, 'issue', all);
          else
            for (const ext of all)
              await patchStaged(world.db.orm, run, 'issue', ext, {
                trashed: true,
                archivedAt: '2025-05-01T00:00:00.000Z',
              });
        });
        for (const ext of TARGETS) expect((await row(world, ext)).archivedAt, ext).toBeNull();
        expect((await row(world, UNTOUCHED)).archivedAt).not.toBeNull();
        const listed = await notes(world, runId, 'changed_here_gone_there');
        expect(listed.filter((n) => n.kind === 'issue')).toHaveLength(TARGETS.length);
      }, 180_000);
    }
  });

  it('the parent pass takes the workspace lock before any row, as every service does', async () => {
    const world = await firstRun();
    const opts = { ...world.options };
    const runId = await world.again('import', opts);
    const spy = spyOnPool(world.db.pool);
    try {
      await world.run(createWritePhase({ only: ['issue-parents'] }), {}, runId, opts);
    } finally {
      spy.stop();
    }
    const texts = spy.statements.map((x) => x.text);
    const lock = texts.findIndex((t) => t.includes('pg_advisory_xact_lock'));
    const firstRowLock = texts.findIndex((t) => /for no key update/i.test(t));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(firstRowLock).toBeGreaterThan(lock);
  }, 180_000);

  it('a number of a team taken by another issue ends the run with team_changed and a line naming the team', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    const opts = { ...world.options };
    const runId = await world.again('import', opts);
    // The source now gives ENG-3 to the issue that was ENG-2: the number is held here by another issue.
    await patchStaged(orm, runId, 'issue', 'iss-eng-2', { identifier: 'ENG-3', number: 3 });
    await expect(world.run(writePhase, {}, runId, opts)).rejects.toMatchObject({
      name: 'WriteStop',
      code: 'team_changed',
    });
    const lines = await orm
      .select()
      .from(importNote)
      .where(and(eq(importNote.runId, runId), eq(importNote.code, 'team_changed')));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'issue',
      teamExternalId: 'team-eng',
      identifier: 'ENG',
    });
    expect(lines[0]?.severity).toBe('blocker');
    // Nothing of the batch was written: ENG-2 is still ENG-2.
    expect((await row(world, 'iss-eng-2')).number).toBe(2);
  }, 180_000);

  describe('what the rule allows is done when the team is written', () => {
    /** The world written and published once, as an import that follows a confirmed dry run does. */
    async function publishedFirst() {
      const world = await importWorld(database());
      const first = await world.confirmed();
      await world.run(writePhase, {}, first.runId, first.options);
      await world.run(publishPhase, {}, first.runId, first.options);
      return world;
    }
    const isPrivate = async (world: World, ext: string) =>
      (
        await world.db.orm
          .select({ p: team.private })
          .from(team)
          .where(eq(team.id, world.id('team', ext)))
      )[0]?.p;
    const membersOf = async (world: World, ext: string) =>
      (
        await world.db.orm
          .select({ m: teamMember.memberId })
          .from(teamMember)
          .where(eq(teamMember.teamId, world.id('team', ext)))
      ).map((r) => r.m);

    for (const policy of POLICIES) {
      it(`a team private there, opened here and unchanged there stays open, under ${policy}`, async () => {
        const world = await importWorld(database());
        const { orm } = world.db;
        const ops = world.id('team', 'team-ops');
        const first = await world.confirmed({ ...world.options, conflicts: policy });
        await world.run(writePhase, {}, first.runId, first.options);
        // An administrator opened OPS after the import published it private: the source still says private.
        await orm
          .update(externalRef)
          .set({
            base: sql`(base - 'unpublished') || ${JSON.stringify({ private: fingerprint(true), members: [] })}::jsonb`,
          })
          .where(eq(externalRef.subjectId, ops));
        await orm.update(team).set({ private: false }).where(eq(team.id, ops));
        const again = await world.confirmed({ ...world.options, conflicts: policy });
        await world.run(writePhase, {}, again.runId, again.options);
        expect(await isPrivate(world, 'team-ops')).toBe(false);
        await world.run(publishPhase, {}, again.runId, again.options);
        expect(await isPrivate(world, 'team-ops')).toBe(false);
      }, 180_000);
    }

    it('somebody who left a team in the source leaves it when the team is written, also when publishing holds the team back', async () => {
      const world = await publishedFirst();
      const { orm } = world.db;
      const eli = world.id('user', 'usr-eli');
      const ben = world.id('user', 'usr-ben');
      expect(await membersOf(world, 'team-eng')).toEqual(expect.arrayContaining([eli, ben]));
      const again = await world.confirmed();
      await dropStaged(orm, again.runId, 'membership', ['mem-eng-eli']);
      await world.run(writePhase, {}, again.runId, again.options);
      // Gone with the team stage: nobody reads the new issues of a team they left until publishing.
      const after = await membersOf(world, 'team-eng');
      expect(after).not.toContain(eli);
      expect(after).toContain(ben);
      // Somebody joined the workspace: publishing holds ENG back, and the removal stays.
      await addMember(orm, world.workspaceId, 'member');
      await world.run(publishPhase, {}, again.runId, again.options);
      expect(await membersOf(world, 'team-eng')).not.toContain(eli);
    }, 180_000);
  });

  it('the brake counts what is not archived here yet, so deleting one issue after another is not stopped by the earlier ones', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    const brake = { minimum: 1, fraction: 0 };
    const opts = { ...world.options };
    for (const gone of [['iss-eng-7'], ['iss-eng-7', 'iss-eng-8']]) {
      const runId = await world.again('import', opts);
      await dropStaged(orm, runId, 'issue', gone);
      await world.run(createWritePhase({ brake }), {}, runId, opts);
    }
    // One at a time, each run finds one missing: both are archived, though two are gone from the source by now.
    expect((await row(world, 'iss-eng-7')).archivedAt).not.toBeNull();
    expect((await row(world, 'iss-eng-8')).archivedAt).not.toBeNull();
  }, 180_000);

  it('a key that lost a team archives nothing of it; most of a team missing archives nothing and says so', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    const opsIssues = await orm
      .select({ id: issue.id, archivedAt: issue.archivedAt })
      .from(issue)
      .where(eq(issue.teamId, world.id('team', 'team-ops')));
    expect(opsIssues.length).toBeGreaterThan(0);
    // The second key does not see OPS (and so ENG's objects still come): nothing of OPS is touched.
    const lost = await secondRun(
      world,
      'keep_local',
      async (run) => {
        await orm
          .delete(importItem)
          .where(
            and(
              eq(importItem.runId, run),
              or(eq(importItem.teamExternalId, 'team-ops'), eq(importItem.externalId, 'team-ops')),
            ),
          );
      },
      { teamIds: ['team-eng', 'team-lab', 'team-old'] },
    );
    const after = await orm
      .select({ id: issue.id, archivedAt: issue.archivedAt })
      .from(issue)
      .where(eq(issue.teamId, world.id('team', 'team-ops')));
    expect(after).toEqual(opsIssues);
    expect(await notes(world, lost, 'missing_in_source')).toEqual([]);

    // Most of ENG's issues are not returned (the ones the source archived on its own do not count as missing): the key may
    // have lost access, so none of them is archived.
    const opts = { ...world.options };
    const brake = await world.again('import', opts);
    await dropStaged(
      orm,
      brake,
      'issue',
      Array.from({ length: 21 }, (_, i) => `iss-eng-${i + 2}`),
    );
    await world.run(createWritePhase({ brake: { minimum: 10, fraction: 0.05 } }), {}, brake, opts);
    const eng = await orm
      .select({ archivedAt: issue.archivedAt })
      .from(issue)
      .where(eq(issue.teamId, world.id('team', 'team-eng')));
    expect(eng.filter((i) => i.archivedAt !== null).length).toBeLessThanOrEqual(5);
    expect((await notes(world, brake, 'missing_too_many')).length).toBe(1);
  }, 180_000);

  for (const outage of [false, true]) {
    it(`a text that no longer holds a file gives up its row, and its object after the commit${outage ? ', and a storage outage never undoes the text' : ''}`, async () => {
      const world = await firstRun();
      const { orm } = world.db;
      const storage = createFakeStorage();
      const one = world.id('issue', 'iss-eng-1');
      const rows = await orm.select().from(embeddedFile).where(eq(embeddedFile.ownerId, one));
      expect(rows.length).toBeGreaterThanOrEqual(3);
      // Two of them have arrived: their objects are stored.
      for (const r of rows.slice(0, 2)) {
        const key = `workspaces/${world.workspaceId}/imported/${r.id}`;
        storage.put(key, new Uint8Array([1, 2, 3]), 'image/png');
        await orm
          .update(embeddedFile)
          .set({
            status: 'ready',
            fileName: 'x.png',
            sizeBytes: 3,
            storageKey: key,
            contentType: 'image/png',
            readyAt: new Date(),
          })
          .where(eq(embeddedFile.id, r.id));
      }
      expect(storage.keys()).toHaveLength(2);
      storage.faults.remove = outage;

      await secondRun(
        world,
        'keep_local',
        (run) =>
          patchStaged(orm, run, 'issue', 'iss-eng-1', { description: 'No pictures any more.' }),
        {},
        { storage },
      );

      expect((await row(world, 'iss-eng-1')).description).toBe('No pictures any more.');
      expect(
        (await orm.select().from(embeddedFile).where(eq(embeddedFile.ownerId, one))).length,
      ).toBe(0);
      // The objects follow, after the commit; when the storage is down they stay (nothing reads them).
      expect(storage.keys()).toHaveLength(outage ? 2 : 0);
    }, 180_000);
  }

  it('a file that failed last time does not count as a change', async () => {
    const world = await firstRun();
    const { orm } = world.db;
    await orm
      .update(embeddedFile)
      .set({ status: 'failed', errorCode: 'not_found' })
      .where(eq(embeddedFile.workspaceId, world.workspaceId));
    const before = await writeFingerprint(orm);
    await secondRun(world, 'keep_local');
    expect(await writeFingerprint(orm)).toEqual(before);
  }, 180_000);

  for (const policy of POLICIES) {
    it(`what was deleted here stays deleted under ${policy}, also when it goes between the lookups and the write`, async () => {
      const world = await firstRun();
      const { orm } = world.db;
      const links = await orm
        .select()
        .from(issueLink)
        .where(eq(issueLink.workspaceId, world.workspaceId));
      const milestone = world.id('milestone', 'ms-atlas-1');
      const link = (links[0] as { id: string }).id;
      await orm.delete(issueLink).where(eq(issueLink.id, link));
      await orm.delete(issueTemplate).where(eq(issueTemplate.workspaceId, world.workspaceId));
      // And a row that disappears after the run has looked at what is here.
      const opts = { ...world.options, conflicts: policy };
      const runId = await world.again('import', opts);
      await world.run(
        createWritePhase({
          afterContext: async () => {
            await orm.delete(projectMilestone).where(eq(projectMilestone.id, milestone));
          },
        }),
        {},
        runId,
        opts,
      );
      expect((await orm.select().from(issueLink).where(eq(issueLink.id, link))).length).toBe(0);
      expect(
        (
          await orm
            .select()
            .from(issueTemplate)
            .where(eq(issueTemplate.workspaceId, world.workspaceId))
        ).length,
      ).toBe(0);
      expect(
        (await orm.select().from(projectMilestone).where(eq(projectMilestone.id, milestone)))
          .length,
      ).toBe(0);
      expect((await notes(world, runId, 'deleted_here')).length).toBeGreaterThanOrEqual(3);
      // Not even a reference was lost: the next run says the same.
      const refs = await orm
        .select()
        .from(externalRef)
        .where(and(eq(externalRef.subjectId, link)));
      expect(refs).toHaveLength(1);
    }, 180_000);
  }
});
