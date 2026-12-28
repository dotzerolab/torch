import {
  externalRef,
  importNote,
  issue,
  issueLabel,
  issueLink,
  issueRelation,
  issueTemplate,
  member,
  projectMilestone,
  savedView,
} from '@torch/shared/db/schema';
import type { ImportOptions } from '@torch/shared/import-access';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Orm } from '../db.ts';
import { addMember } from '../test/fixtures.ts';
import { applyMapped, applyPeople } from '../test/linear/apply.ts';
import { NOW } from '../test/linear/map-world.ts';
import {
  contextFor,
  copyRun,
  prepareWorkspace,
  runRow,
  useFileHosts,
} from '../test/linear/plan-run.ts';
import { type Staged, stageSmallWorld } from '../test/linear/staged.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { loadHere, loadHereMembers, loadHereTeams, loadPeopleRefs } from './here.ts';
import { importedId } from './ids.ts';
import { ContextBuilder } from './map/context.ts';
import { mapItem } from './map/index.ts';
import type { SourceItem } from './map/types.ts';
import { decideField, decideObject, fingerprint, mergeSet } from './merge.ts';
import { createPlanPhase, PlanStop, planPhase } from './plan.ts';

const databaseUrl = process.env.DATABASE_URL;
const FOUR = ['team-eng', 'team-ops', 'team-lab', 'team-old'];

const ALL_COUNTS = {
  user: { found: 8, create: 7, update: 0, same: 1, conflict: 0, skipped: 0 },
  team: { found: 5, create: 4, update: 0, same: 0, conflict: 0, skipped: 1 },
  state: { found: 22, create: 19, update: 0, same: 0, conflict: 0, skipped: 3 },
  label: { found: 12, create: 11, update: 0, same: 0, conflict: 0, skipped: 1 },
  cycle: { found: 7, create: 7, update: 0, same: 0, conflict: 0, skipped: 0 },
  project: { found: 4, create: 4, update: 0, same: 0, conflict: 0, skipped: 0 },
  milestone: { found: 5, create: 5, update: 0, same: 0, conflict: 0, skipped: 0 },
  project_update: { found: 4, create: 4, update: 0, same: 0, conflict: 0, skipped: 0 },
  initiative: { found: 2, create: 1, update: 0, same: 0, conflict: 0, skipped: 1 },
  document: { found: 7, create: 5, update: 0, same: 0, conflict: 0, skipped: 2 },
  issue: { found: 40, create: 37, update: 0, same: 0, conflict: 0, skipped: 3 },
  relation: { found: 9, create: 6, update: 0, same: 0, conflict: 0, skipped: 3 },
  comment: { found: 60, create: 50, update: 0, same: 0, conflict: 0, skipped: 10 },
  link: { found: 6, create: 6, update: 0, same: 0, conflict: 0, skipped: 0 },
  view: { found: 6, create: 2, update: 0, same: 0, conflict: 0, skipped: 4 },
  template: { found: 6, create: 2, update: 0, same: 0, conflict: 0, skipped: 4 },
};

describe.skipIf(!databaseUrl)('planPhase (Postgres)', () => {
  const database = useSharedDatabase();

  const optionsOf = (
    staged: Staged,
    over: Partial<ImportOptions> = {},
    teams?: string[],
  ): ImportOptions => ({
    teamIds: teams ?? [
      ...new Set(staged.items.filter((i) => i.kind === 'team').map((i) => i.externalId)),
    ],
    privateTeamIds: [],
    emailOverrides: {},
    workspaceDocumentsTeamId: null,
    conflicts: 'keep_local',
    confirmExposure: false,
    ...over,
  });

  async function world(teams?: string[]) {
    const db = database();
    const staged = await stageSmallWorld(db, teams ? { teamIds: teams } : {});
    await prepareWorkspace(db.orm, staged);
    useFileHosts(staged.fileHosts);
    return { db, staged, options: optionsOf(staged, {}, teams) };
  }

  /** A fingerprint of every table outside the import tables: what was there, and how many times it was written. */
  async function tables(orm: Orm): Promise<Record<string, string>> {
    const names = await orm.execute<{ tablename: string }>(
      sql`select tablename from pg_tables where schemaname = 'public' and tablename not like 'import\\_%' and tablename not like '\\_\\_%' order by 1`,
    );
    const out: Record<string, string> = {};
    for (const { tablename } of names.rows) {
      const hash = await orm.execute<{ h: string }>(
        sql.raw(
          `select md5(coalesce(string_agg(ctid::text || ':' || xmin::text, ',' order by ctid::text), '')) as h from "${tablename}"`,
        ),
      );
      out[tablename] = hash.rows[0]?.h ?? '';
    }
    return out;
  }

  const notesOf = (orm: Orm, runId: string) =>
    orm.select().from(importNote).where(eq(importNote.runId, runId));

  it('a dry run of the small world writes nothing outside the import tables, and its counts are the hand-written ones', async () => {
    const { db, staged, options } = await world();
    const before = await tables(db.orm);
    const ctx = await contextFor(db.orm, staged.run.runId, options);
    await planPhase(ctx);
    expect(await tables(db.orm)).toEqual(before);
    expect(ctx.storage).toBeUndefined();

    const row = await runRow(db.orm, staged.run.runId);
    const summary = row.summary as {
      counts: unknown;
      blockers: number;
      files: { count: number };
      teams: { key: string }[];
    };
    expect(summary.counts).toEqual(ALL_COUNTS);
    // Five files in ENG-1, one in the link, one long comment kept whole as a file, and the oversized texts.
    expect(summary.files.count).toBeGreaterThan(5);
    expect(summary.teams.map((t) => t.key).sort()).toEqual(
      ['LAB', 'LONGKEYED', 'OLD', 'OPS', 'ENG'].sort(),
    );

    // The blockers: a nine-letter key, and the two public teams that people of this workspace will see and do not see there.
    const notes = await notesOf(db.orm, staged.run.runId);
    const blockers = notes
      .filter((n) => n.severity === 'blocker')
      .map((n) => n.code)
      .sort();
    expect(blockers).toEqual(['exposure', 'exposure', 'team_key_invalid']);
    expect(summary.blockers).toBe(3);
    expect(row.progress).toMatchObject({ done: expect.any(Number), total: expect.any(Number) });
  }, 60_000);

  it('a note about an object of a team carries the team, always', async () => {
    const { db, staged, options } = await world();
    await planPhase(await contextFor(db.orm, staged.run.runId, options));
    const notes = await notesOf(db.orm, staged.run.runId);
    for (const n of notes) {
      if (['issue', 'state', 'cycle', 'relation', 'link', 'team'].includes(n.kind ?? '')) {
        expect(n.teamExternalId, `${n.kind} ${n.code}`).not.toBeNull();
      }
    }
    // The report keeps what the source says short.
    for (const n of notes) {
      for (const value of Object.values(n.data))
        if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(501);
    }
  }, 60_000);

  // What belongs to no team is in no table of who will see what: the report says so, once, when something of it comes over.
  describe('the line about what has no team', () => {
    const lines = async (orm: Orm, runId: string) =>
      (await notesOf(orm, runId))
        .filter((n) => n.code === 'no_team_visibility')
        .map(({ severity, kind, teamExternalId, identifier, url, data }) => ({
          severity,
          kind,
          teamExternalId,
          identifier,
          url,
          data,
        }));
    const ONE = [
      {
        severity: 'warning',
        kind: null,
        teamExternalId: null,
        identifier: null,
        url: null,
        data: {},
      },
    ];

    async function planned(
      over: Partial<ImportOptions>,
      without: ('initiative' | 'workspaceDocument')[] = [],
    ) {
      const { db, staged, options } = await world(FOUR);
      if (without.includes('initiative'))
        await db.pool.query(
          `delete from import_item where run_id = $1 and kind in ('initiative', 'initiative_update', 'initiative_project')`,
          [staged.run.runId],
        );
      if (without.includes('workspaceDocument'))
        await db.pool.query(
          `delete from import_item where run_id = $1 and kind = 'document' and payload ->> 'isWorkspaceLevel' = 'true'`,
          [staged.run.runId],
        );
      await planPhase(
        await contextFor(db.orm, staged.run.runId, {
          ...options,
          confirmExposure: true,
          ...over,
        }),
      );
      return lines(db.orm, staged.run.runId);
    }

    it('is there once when a public initiative and a workspace document come over', async () => {
      expect(await planned({ workspaceDocumentsTeamId: 'team-eng' })).toEqual(ONE);
    }, 60_000);

    it('is there with a public initiative alone', async () => {
      expect(await planned({ workspaceDocumentsTeamId: null })).toEqual(ONE);
      expect(
        await planned({ workspaceDocumentsTeamId: 'team-eng' }, ['workspaceDocument']),
      ).toEqual(ONE);
    }, 60_000);

    it('is there with a document of the workspace alone', async () => {
      expect(await planned({ workspaceDocumentsTeamId: 'team-eng' }, ['initiative'])).toEqual(ONE);
    }, 60_000);

    it('is not there with neither, nor when no team was picked for the documents and there is no initiative', async () => {
      expect(
        await planned({ workspaceDocumentsTeamId: 'team-eng' }, [
          'initiative',
          'workspaceDocument',
        ]),
      ).toEqual([]);
      expect(await planned({ workspaceDocumentsTeamId: null }, ['initiative'])).toEqual([]);
    }, 60_000);

    it('is written once by an import that follows the check, and once when the planning is taken up again', async () => {
      const { db, staged, options } = await world(FOUR);
      const choice = { ...options, confirmExposure: true };
      await planPhase(await contextFor(db.orm, staged.run.runId, choice));
      // The same run again from where it is saved: the line is not written twice.
      await planPhase(await contextFor(db.orm, staged.run.runId, choice));
      expect(await lines(db.orm, staged.run.runId)).toEqual(ONE);
      const second = await copyRun(db.orm, staged.run.runId, 'import', choice, staged.run.runId);
      await planPhase(await contextFor(db.orm, second, choice));
      expect(await lines(db.orm, second)).toEqual(ONE);
    }, 60_000);
  });

  describe('who will see what', () => {
    it('a member with no account there and a guest there who is a member here are extra on a public team; marked private, nobody is', async () => {
      const { db, staged, options } = await world(FOUR);
      // A person here with the address of the Linear guest: a member here, a guest there who is not in OLD.
      await addMember(db.orm, staged.run.fixture.workspaceId, 'member', {
        email: 'dev.rao@example.test',
        name: 'Dev Here',
      });
      await db.orm
        .update(member)
        .set({ activatedAt: new Date('2025-01-01') })
        .where(eq(member.email, 'dev.rao@example.test'));
      const first = await contextFor(db.orm, staged.run.runId, options);
      await planPhase(first);
      const summary = (await runRow(db.orm, staged.run.runId)).summary as {
        exposure: {
          teamExternalId: string;
          extra: { name: string; why: string }[];
          pending: string[];
        }[];
      };
      const old = summary.exposure.find((e) => e.teamExternalId === 'team-old');
      expect(old?.extra.map((e) => `${e.name}:${e.why}`)).toContain('Dev Here:cannot_see_it_there');
      expect(old?.extra.some((e) => e.why === 'no_linear_account')).toBe(true);
      const notes = await notesOf(db.orm, staged.run.runId);
      expect(
        notes.filter((n) => n.code === 'exposure' && n.severity === 'blocker').length,
      ).toBeGreaterThan(0);

      // The same team marked private here: nobody is extra, and the people of the team in the source are to add.
      const second = await copyRun(db.orm, staged.run.runId, 'dry_run', {
        ...options,
        privateTeamIds: ['team-old'],
      });
      await planPhase(
        await contextFor(db.orm, second, { ...options, privateTeamIds: ['team-old'] }),
      );
      const again = (await runRow(db.orm, second)).summary as typeof summary;
      const oldPrivate = again.exposure.find((e) => e.teamExternalId === 'team-old');
      expect(oldPrivate?.extra).toEqual([]);
      expect(oldPrivate?.pending).toEqual(['usr-ada', 'usr-ben']);
    }, 60_000);

    it('without the confirmation an extra person is a blocker; with it, a warning', async () => {
      const { db, staged, options } = await world(FOUR);
      await planPhase(await contextFor(db.orm, staged.run.runId, options));
      const blocker = (await notesOf(db.orm, staged.run.runId)).filter(
        (n) => n.code === 'exposure',
      );
      expect(blocker.length).toBeGreaterThan(0);
      expect(blocker.every((n) => n.severity === 'blocker' && n.teamExternalId !== null)).toBe(
        true,
      );
      const confirmed = { ...options, confirmExposure: true };
      const second = await copyRun(db.orm, staged.run.runId, 'dry_run', confirmed);
      await planPhase(await contextFor(db.orm, second, confirmed));
      const warn = (await notesOf(db.orm, second)).filter((n) => n.code === 'exposure');
      expect(warn.length).toBe(blocker.length);
      expect(warn.every((n) => n.severity === 'warning')).toBe(true);
      expect(((await runRow(db.orm, second)).summary as { blockers: number }).blockers).toBe(0);
    }, 60_000);

    it('a member added here after the dry run stops the import before the first write', async () => {
      const { db, staged, options } = await world(FOUR);
      const confirmed = { ...options, confirmExposure: true };
      const dry = await contextFor(db.orm, staged.run.runId, confirmed);
      await planPhase(dry);
      const dryId = staged.run.runId;
      expect(((await runRow(db.orm, dryId)).summary as { blockers: number }).blockers).toBe(0);

      // Nothing changed: the import goes through its planning without stopping.
      const calm = await copyRun(db.orm, dryId, 'import', confirmed, dryId);
      await planPhase(await contextFor(db.orm, calm, confirmed));

      // Somebody joins the workspace after the dry run: they will see the public teams too.
      await addMember(db.orm, staged.run.fixture.workspaceId, 'member', { name: 'Joined Later' });
      await db.orm
        .update(member)
        .set({ activatedAt: new Date('2025-01-01') })
        .where(eq(member.name, 'Joined Later'));
      const late = await copyRun(db.orm, calm, 'import', confirmed, dryId);
      const before = await tables(db.orm);
      await expect(planPhase(await contextFor(db.orm, late, confirmed))).rejects.toBeInstanceOf(
        PlanStop,
      );
      expect(await tables(db.orm)).toEqual(before);
      const blockers = (await notesOf(db.orm, late)).filter((n) => n.severity === 'blocker');
      expect(blockers.length).toBeGreaterThan(0);
      expect(
        blockers.every((n) => n.code === 'exposure' && n.data.changedSinceDryRun === true),
      ).toBe(true);
    }, 90_000);
  });

  it('an import with no dry run, or whose dry run has no summary, compares with an empty list: every extra person blocks', async () => {
    const { db, staged, options } = await world(FOUR);
    const confirmed = { ...options, confirmExposure: true };
    // The dry run of this import was never planned: it has no summary.
    const noSummary = await copyRun(
      db.orm,
      staged.run.runId,
      'import',
      confirmed,
      staged.run.runId,
    );
    const before = await tables(db.orm);
    await expect(planPhase(await contextFor(db.orm, noSummary, confirmed))).rejects.toBeInstanceOf(
      PlanStop,
    );
    expect(await tables(db.orm)).toEqual(before);
    const blockers = (await notesOf(db.orm, noSummary)).filter((n) => n.severity === 'blocker');
    expect(blockers.length).toBeGreaterThan(0);
    expect(blockers.every((n) => n.code === 'exposure' && n.data.changedSinceDryRun === true)).toBe(
      true,
    );
    // No dry run at all.
    const none = await copyRun(db.orm, noSummary, 'import', confirmed, null);
    await expect(planPhase(await contextFor(db.orm, none, confirmed))).rejects.toBeInstanceOf(
      PlanStop,
    );
    expect(
      (await notesOf(db.orm, none)).filter((n) => n.code === 'exposure' && n.severity === 'blocker')
        .length,
    ).toBeGreaterThan(0);
  }, 90_000);

  describe('after an import', () => {
    /** What the import would write, written (the writer of a later step does the real thing). */
    async function imported() {
      const { db, staged, options } = await world(FOUR);
      const workspaceId = staged.run.fixture.workspaceId;
      const confirmed = { ...options, confirmExposure: true };
      const hereMembers = await loadHereMembers(db.orm, workspaceId);
      const builder = new ContextBuilder({
        workspaceId,
        now: NOW,
        options: confirmed,
        orgUrlKeys: [staged.organization.urlKey, ...staged.organization.previousUrlKeys],
        fileHosts: staged.fileHosts,
        hereMembers,
        refs: await loadPeopleRefs(db.orm, workspaceId),
        hereTeams: await loadHereTeams(db.orm, workspaceId),
      });
      for (const i of staged.items) builder.add(i.kind, i as unknown as SourceItem);
      const map = builder.finish();
      const list: {
        mapped: Extract<NonNullable<ReturnType<typeof mapItem>>, { fields: unknown }>;
        item: SourceItem;
      }[] = [];
      for (const i of staged.items) {
        if (i.kind === 'user') continue;
        const m = mapItem(i.kind, i as unknown as SourceItem, map);
        if (m && !('skip' in m)) list.push({ mapped: m, item: i as unknown as SourceItem });
      }
      await db.orm.transaction(async (tx) => {
        await applyPeople(tx, workspaceId, map, NOW);
        await applyMapped(tx, workspaceId, map, list, {
          refs: true,
          fileHost: staged.fileHosts[0],
        });
      });
      return { db, staged, options: confirmed, map, list, workspaceId };
    }

    it('with nothing edited, every field of every kind decides "same", read from the real database', async () => {
      const { db, map, list, workspaceId } = await imported();
      const wrong: string[] = [];
      const byKind = new Map<string, typeof list>();
      for (const e of list) byKind.set(e.mapped.kind, [...(byKind.get(e.mapped.kind) ?? []), e]);
      for (const [kind, entries] of byKind) {
        const here = await loadHere(
          db.orm,
          workspaceId,
          kind as never,
          entries.map((e) => e.mapped.id),
        );
        for (const { mapped } of entries) {
          const row = here.get(mapped.id);
          if (!row) {
            wrong.push(`${kind} ${mapped.externalId}: not found here`);
            continue;
          }
          if (!row.base) wrong.push(`${kind} ${mapped.externalId}: no base`);
          for (const [field, value] of Object.entries(mapped.fields)) {
            const verdict = decideField(
              typeof row.base?.[field] === 'string' ? (row.base[field] as string) : undefined,
              fingerprint(value),
              fingerprint(row.fields[field]),
            );
            if (verdict !== 'same') wrong.push(`${kind} ${mapped.externalId}.${field}: ${verdict}`);
          }
          for (const [name, ids] of Object.entries(mapped.sets)) {
            const merged = mergeSet(
              (row.base?.[name] as string[]) ?? [],
              ids,
              row.sets[name] ?? [],
            );
            if (merged.add.length + merged.remove.length > 0)
              wrong.push(`${kind} ${mapped.externalId} set ${name}`);
            if (JSON.stringify(row.sets[name] ?? []) !== JSON.stringify(ids))
              wrong.push(`${kind} ${mapped.externalId} set ${name} differs`);
          }
          const decision = decideObject(mapped, row, row.base, { conflicts: 'keep_local' });
          if (decision.op !== 'same' || decision.conflicts.length > 0)
            wrong.push(`${kind} ${mapped.externalId}: ${decision.op}`);
        }
      }
      expect(wrong).toEqual([]);
      expect(map.teams.size).toBe(4);
    }, 90_000);

    it('a second dry run after an import and no change: all same', async () => {
      const { db, staged, options } = await imported();
      const second = await copyRun(db.orm, staged.run.runId, 'dry_run', options);
      await planPhase(await contextFor(db.orm, second, options));
      const summary = (await runRow(db.orm, second)).summary as {
        counts: Record<string, Record<string, number>>;
      };
      for (const [kind, c] of Object.entries(summary.counts)) {
        expect(c, kind).toMatchObject({ create: 0, update: 0, conflict: 0 });
        expect((c.same ?? 0) + (c.skipped ?? 0), kind).toBe(c.found);
      }
      const notes = await notesOf(db.orm, second);
      expect(notes.filter((n) => n.code === 'conflict')).toEqual([]);
    }, 90_000);

    it('one edit here of each kind of value is kept, and only those', async () => {
      const { db, staged, options, workspaceId } = await imported();
      const orm = db.orm;
      const e1 = importedId(workspaceId, 'issue', 'iss-eng-1');
      const todo = importedId(workspaceId, 'state', 'st-eng-todo');
      const bug = importedId(workspaceId, 'label', 'lbl-bug');
      const [row] = await orm.select({ teamId: issue.teamId }).from(issue).where(eq(issue.id, e1));
      await orm
        .update(issue)
        .set({
          title: 'Typed here',
          dueDate: '2030-01-01',
          priority: 4,
          createdAt: new Date('2020-01-01T00:00:00Z'),
          stateId: todo,
          completedAt: null,
        })
        .where(eq(issue.id, e1));
      await orm.insert(issueLabel).values({
        workspaceId,
        teamId: (row as { teamId: string }).teamId,
        issueId: e1,
        labelId: bug,
      });

      // The dry run keeps all of it, and says nothing: nobody changed those in the source.
      const second = await copyRun(orm, staged.run.runId, 'dry_run', options);
      await planPhase(await contextFor(orm, second, options));
      const kept = (await runRow(orm, second)).summary as {
        counts: { issue: Record<string, number> };
      };
      expect(kept.counts.issue).toMatchObject({ update: 0, conflict: 0, create: 0 });
      expect((await notesOf(orm, second)).filter((n) => n.code === 'conflict')).toEqual([]);
      const afterwards = await orm.select().from(issue).where(eq(issue.id, e1));
      expect(afterwards[0]).toMatchObject({
        title: 'Typed here',
        dueDate: '2030-01-01',
        priority: 4,
        stateId: todo,
      });
      const labels = await orm.select().from(issueLabel).where(eq(issueLabel.issueId, e1));
      expect(labels.map((l) => l.labelId)).toContain(bug);

      // Per field: exactly the edited ones are "keep", the others "same".
      const here = await loadHere(orm, workspaceId, 'issue', [e1]);
      const entry = here.get(e1);
      const item = staged.items.find(
        (i) => i.kind === 'issue' && i.externalId === 'iss-eng-1',
      ) as unknown as SourceItem;
      const builder = new ContextBuilder({
        workspaceId,
        now: NOW,
        options,
        orgUrlKeys: [staged.organization.urlKey],
        fileHosts: staged.fileHosts,
        hereMembers: await loadHereMembers(orm, workspaceId),
        refs: await loadPeopleRefs(orm, workspaceId),
        hereTeams: await loadHereTeams(orm, workspaceId),
      });
      for (const i of staged.items) builder.add(i.kind, i as unknown as SourceItem);
      const mapped = mapItem('issue', item, builder.finish());
      if (!mapped || 'skip' in mapped || !entry) throw new Error('no issue');
      const verdicts = Object.fromEntries(
        Object.entries(mapped.fields).map(([field, value]) => [
          field,
          decideField(
            entry.base?.[field] as string,
            fingerprint(value),
            fingerprint(entry.fields[field]),
          ),
        ]),
      );
      const keptFields = Object.entries(verdicts)
        .filter(([, v]) => v === 'keep')
        .map(([f]) => f)
        .sort();
      expect(keptFields).toEqual(['createdAt', 'dueDate', 'priority', 'state', 'title']);
      expect(Object.values(verdicts).filter((v) => v !== 'keep' && v !== 'same')).toEqual([]);
      const decision = decideObject(mapped, entry, entry.base, { conflicts: 'keep_local' });
      expect(decision.set).toEqual({});
      expect(decision.sets.labels).toEqual({ add: [], remove: [] });
    }, 90_000);

    describe('what a person deletes here', () => {
      const KINDS = ['link', 'relation', 'milestone', 'template', 'view'] as const;
      const TABLES = {
        link: issueLink,
        relation: issueRelation,
        milestone: projectMilestone,
        template: issueTemplate,
        view: savedView,
      } as const;

      async function deletedHere() {
        const w = await imported();
        const ids = {} as Record<(typeof KINDS)[number], string>;
        for (const kind of KINDS) {
          const entry = w.list.find((e) => e.mapped.kind === kind);
          if (!entry) throw new Error(`no ${kind} in the small world`);
          ids[kind] = entry.mapped.id;
          await w.db.orm.delete(TABLES[kind]).where(eq(TABLES[kind].id, entry.mapped.id));
        }
        return { ...w, ids };
      }

      for (const policy of ['keep_local', 'take_source'] as const) {
        it(`stays deleted at the next dry run, counted once as skipped, under ${policy}`, async () => {
          const { db, staged, options, ids } = await deletedHere();
          const mine = { ...options, conflicts: policy };
          const second = await copyRun(db.orm, staged.run.runId, 'dry_run', mine);
          await planPhase(await contextFor(db.orm, second, mine));
          const summary = (await runRow(db.orm, second)).summary as {
            counts: Record<string, Record<string, number>>;
          };
          for (const kind of KINDS) {
            expect(summary.counts[kind]?.create, kind).toBe(0);
            expect(summary.counts[kind]?.update, kind).toBe(0);
          }
          const gone = (await notesOf(db.orm, second)).filter((n) => n.code === 'deleted_here');
          expect(gone.map((n) => n.kind).sort()).toEqual([...KINDS].sort());
          expect(gone.every((n) => n.severity === 'info')).toBe(true);
          // Nothing was written: the rows are still gone.
          for (const kind of KINDS) {
            const rows = await db.orm
              .select()
              .from(TABLES[kind])
              .where(eq(TABLES[kind].id, ids[kind]));
            expect(rows, kind).toEqual([]);
          }
        }, 90_000);
      }

      it('is counted as skipped, and what hangs on a deleted milestone keeps what is here without a conflict', async () => {
        const { db, staged, options, ids } = await deletedHere();
        const second = await copyRun(db.orm, staged.run.runId, 'dry_run', options);
        await planPhase(await contextFor(db.orm, second, options));
        const summary = (await runRow(db.orm, second)).summary as {
          counts: Record<string, Record<string, number>>;
        };
        for (const kind of KINDS) {
          const c = summary.counts[kind] as Record<string, number>;
          expect(c.skipped ?? 0, kind).toBeGreaterThanOrEqual(1);
          expect((c.same ?? 0) + (c.skipped ?? 0), kind).toBe(c.found);
        }
        expect(summary.counts.issue).toMatchObject({ create: 0, update: 0, conflict: 0 });
        expect((await notesOf(db.orm, second)).filter((n) => n.code === 'conflict')).toEqual([]);
        void ids;
      }, 90_000);

      it('an object that never was here is still created', async () => {
        const { db, staged, options, ids, workspaceId } = await deletedHere();
        // Take away the reference of the link too: the run never knew it.
        await db.orm
          .delete(externalRef)
          .where(
            and(eq(externalRef.workspaceId, workspaceId), eq(externalRef.subjectId, ids.link)),
          );
        const second = await copyRun(db.orm, staged.run.runId, 'dry_run', options);
        await planPhase(await contextFor(db.orm, second, options));
        const summary = (await runRow(db.orm, second)).summary as {
          counts: Record<string, Record<string, number>>;
        };
        expect(summary.counts.link?.create).toBe(1);
        expect(summary.counts.relation?.create).toBe(0);
        const gone = (await notesOf(db.orm, second)).filter((n) => n.code === 'deleted_here');
        expect(gone.map((n) => n.kind).sort()).toEqual([
          'milestone',
          'relation',
          'template',
          'view',
        ]);
      }, 90_000);
    });

    it('an edit here and a change there to the same field is a conflict in the report, with the issue and its team', async () => {
      const { db, staged, options, workspaceId } = await imported();
      const orm = db.orm;
      await orm
        .update(issue)
        .set({ title: 'Typed here' })
        .where(eq(issue.id, importedId(workspaceId, 'issue', 'iss-eng-1')));
      const second = await copyRun(orm, staged.run.runId, 'dry_run', options);
      await orm.execute(
        sql`update import_item set payload = jsonb_set(payload, '{title}', '"Changed there"') where run_id = ${second}::uuid and kind = 'issue' and external_id = 'iss-eng-1'`,
      );
      await planPhase(await contextFor(orm, second, options));
      const summary = (await runRow(orm, second)).summary as {
        counts: { issue: Record<string, number> };
      };
      expect(summary.counts.issue).toMatchObject({ conflict: 1, create: 0, update: 0 });
      const conflicts = (await notesOf(orm, second)).filter((n) => n.code === 'conflict');
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toMatchObject({
        teamExternalId: 'team-eng',
        identifier: 'ENG-1',
        kind: 'issue',
        data: { field: 'title', source: 'Changed there', here: 'Typed here' },
      });
      // Taking the source's value is the admin's choice, and then the conflict is still said.
      const third = await copyRun(orm, second, 'dry_run', { ...options, conflicts: 'take_source' });
      await orm.execute(
        sql`update import_item set payload = jsonb_set(payload, '{title}', '"Changed there"') where run_id = ${third}::uuid and kind = 'issue' and external_id = 'iss-eng-1'`,
      );
      await planPhase(await contextFor(orm, third, { ...options, conflicts: 'take_source' }));
      const taken = (await runRow(orm, third)).summary as {
        counts: { issue: Record<string, number> };
      };
      expect(taken.counts.issue).toMatchObject({ conflict: 1 });
    }, 90_000);
  });

  it('goes on where it stopped, with the same result and each note once', async () => {
    const { db, staged, options } = await world(FOUR);
    const stopper = new AbortController();
    let blocks = 0;
    const first = createPlanPhase({
      blockSize: 20,
      onBlock: () => {
        if (++blocks === 5) stopper.abort();
      },
    });
    await first(await contextFor(db.orm, staged.run.runId, options, { signal: stopper.signal }));
    const partial = (await runRow(db.orm, staged.run.runId)).position as {
      plan?: { stage: number };
    };
    expect(partial.plan?.stage).toBeLessThan(15);
    await createPlanPhase({ blockSize: 20 })(await contextFor(db.orm, staged.run.runId, options));
    const resumed = await notesOf(db.orm, staged.run.runId);
    const resumedCounts = (await runRow(db.orm, staged.run.runId)).summary;

    const second = await copyRun(db.orm, staged.run.runId, 'dry_run', options);
    await createPlanPhase({ blockSize: 20 })(await contextFor(db.orm, second, options));
    const whole = await notesOf(db.orm, second);
    expect(resumedCounts).toEqual((await runRow(db.orm, second)).summary);
    const key = (n: {
      code: string;
      kind: string | null;
      identifier: string | null;
      data: unknown;
    }) => `${n.code}|${n.kind}|${n.identifier}|${JSON.stringify(n.data)}`;
    expect(resumed.map(key).sort()).toEqual(whole.map(key).sort());
  }, 90_000);
});
