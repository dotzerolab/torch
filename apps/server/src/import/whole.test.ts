// The whole move as an owner makes it, from typing the key to finishing, through the routes, with the real runner and the
// stand-in of the source. What arrived is counted and read back against the invented world, by hand. The key is looked
// for everywhere it must never be: every table, every log line, every answer, every stored file, at every step and after
// the failures too. All the teams first, then a choice that leaves out a team other things point to.
import {
  comment,
  cycle,
  document,
  embeddedFile,
  issue,
  label,
  member,
  project,
  projectMilestone,
  projectUpdate,
  team,
  workflowState,
} from '@torch/shared/db/schema';
import type { ImportCounts } from '@torch/shared/import-access';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { at } from '../test/linear/fixtures.ts';
import { type Move, startMove } from '../test/linear/move.ts';
import { callTool, connectMcp } from '../test/mcp.ts';
import { makePersonalToken } from '../test/member-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';

const databaseUrl = process.env.DATABASE_URL;

/**
 * Per kind, what the world holds for these teams: found, made here, left out. Counted by hand from `smallWorld`
 * (a comment on a project, an update, a document or an initiative is written into that text, so it is "left out" as a
 * comment; a multi-select label group has no place here; a view of no team or of projects and a template that is not an
 * issue template are left out).
 */
const ALL_COUNTS = {
  user: [8, 4, 0], // four match the people here; three are new, one is an application
  team: [4, 4, 0],
  state: [19, 19, 0], // 9 engineering, 5 operations, 3 lab, 2 old
  label: [12, 11, 1],
  cycle: [7, 7, 0],
  project: [4, 4, 0],
  milestone: [5, 5, 0],
  project_update: [4, 4, 0],
  initiative: [2, 1, 1],
  document: [7, 6, 1], // the personal one stays there
  issue: [37, 37, 0], // 22 + 8 + 3 + 4; the three of the long key are not chosen
  relation: [9, 6, 3], // a relation written from both ends is one
  comment: [60, 50, 10],
  link: [6, 6, 0],
  view: [6, 2, 4],
  template: [6, 2, 4],
};

/** Made here when only the engineering team and the retired one are chosen. */
const SOME_CREATED = {
  team: 2,
  state: 11, // 9 engineering, 2 old
  label: 9, // 2 of the workspace, 7 of engineering
  cycle: 5,
  project: 3, // Atlas, Bridge (engineering and operations), Lantern
  milestone: 4,
  project_update: 3,
  initiative: 1,
  document: 5, // handbook, brief, notes of an issue, house rules, the trashed page
  issue: 26, // 22 + 4
  relation: 5, // the one into operations is left out with it
  comment: 47, // 26 on engineering issues, 1 on the trashed one, 20 more
  link: 4,
  view: 1,
  template: 1,
};

/** Every row of every table, the stored files and everything said, as one list of places to search. */
async function everywhere(m: Move): Promise<{ place: string; text: string }[]> {
  const places: { place: string; text: string }[] = [];
  const tables = await m.db.pool.query<{ tablename: string }>(
    `select tablename from pg_tables where schemaname = 'public' order by 1`,
  );
  for (const { tablename } of tables.rows) {
    const rows = await m.db.pool.query<{ row: string }>(
      `select t::text as row from "${tablename}" t`,
    );
    places.push({ place: `table ${tablename}`, text: rows.rows.map((r) => r.row).join('\n') });
  }
  for (const key of m.storage.keys()) {
    const bytes = await m.storage.readStart(key, 100_000);
    places.push({ place: `file ${key}`, text: `${key} ${new TextDecoder().decode(bytes)}` });
  }
  places.push({ place: 'logs', text: m.logs.join('\n') });
  for (const answer of m.answers) places.push({ place: answer.label, text: answer.body });
  return places;
}

/** Where the key, whole, in part or written as bytes, was found. */
async function placesWithTheKey(m: Move): Promise<string[]> {
  const key = m.fake.keys.owner;
  const secret = key.slice('fake_'.length);
  const needles = [
    secret,
    secret.slice(0, 16),
    secret.slice(-16),
    Buffer.from(key).toString('hex'),
    Buffer.from(key).toString('base64'),
    Buffer.from(key).toString('base64url'),
  ];
  return (await everywhere(m))
    .filter(({ text }) => needles.some((needle) => text.includes(needle)))
    .map(({ place }) => place);
}

const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

describe.skipIf(!databaseUrl)('the whole move, every team (Postgres)', () => {
  const database = useSharedDatabase();
  let m: Move;

  beforeAll(async () => {
    m = await startMove(database());
  });
  afterAll(async () => {
    await m.stop();
  });

  const CHOSEN = ['team-eng', 'team-ops', 'team-lab', 'team-old'];

  it('counts what arrived, and the key is nowhere at any step', async () => {
    // A workspace this small is never worth counting: no statement asks for statistics, from start to end.
    const spy = spyOnPool(m.db.pool);
    await m.connect();
    const dry = await m.run('dry_run', m.options(CHOSEN));
    // The key is in its row here, sealed, waiting for the import.
    const sealed = await m.db.pool.query('select key_ciphertext from import_connection');
    expect(sealed.rows.filter((r) => r.key_ciphertext !== null)).toHaveLength(1);
    expect(await placesWithTheKey(m)).toEqual([]);

    const done = await m.run('import', m.options(CHOSEN), dry.run.id);
    spy.stop();
    expect(spy.statements.filter(({ text }) => /^\s*analyze\b/i.test(text))).toEqual([]);
    const counts: Partial<ImportCounts> = done.report?.counts ?? {};
    expect(
      Object.fromEntries(
        Object.entries(counts).map(([kind, n]) => [kind, [n.found, n.create, n.skipped]]),
      ),
    ).toEqual(ALL_COUNTS);
    const kept = await m.db.pool.query('select key_ciphertext from import_connection');
    expect(kept.rows.every((r) => r.key_ciphertext === null)).toBe(true);
    const staged = await m.db.pool.query('select count(*)::int as n from import_item');
    expect(staged.rows[0].n).toBe(0);
    expect(await placesWithTheKey(m)).toEqual([]);
  }, 600_000);

  it('ten things, field by field', async () => {
    const { orm, w } = m;
    const one = <T>(rows: T[]): T => {
      expect(rows).toHaveLength(1);
      return rows[0] as T;
    };
    const teamOf = async (key: string) =>
      one(
        await orm
          .select()
          .from(team)
          .where(and(eq(team.workspaceId, w), eq(team.key, key))),
      );
    const eng = await teamOf('ENG');
    const ada = m.idOf('owner');
    const ben = m.idOf('admin');

    // 1. A team: private there, private here, held until the move is finished, its next number free of the old ones.
    expect(await teamOf('OPS')).toMatchObject({
      name: 'Operations',
      private: true,
      movingFrom: 'linear',
      timezone: 'Europe/Berlin',
      cyclesEnabled: true,
      triageEnabled: false,
      // T-shirt sizes have no scale here: the points behind them are kept.
      estimateScale: 'fibonacci',
      issueCounter: 9,
    });
    expect(eng).toMatchObject({ private: false, triageEnabled: true, issueCounter: 22 });

    // 2. A state.
    const review = one(
      await orm
        .select()
        .from(workflowState)
        .where(and(eq(workflowState.teamId, eng.id), eq(workflowState.name, 'In Review'))),
    );
    expect(review).toMatchObject({ type: 'started', position: 4, color: '#999999' });

    // 3. A label inside a group.
    const area = one(
      await orm
        .select()
        .from(label)
        .where(and(eq(label.workspaceId, w), eq(label.name, 'Area'))),
    );
    const web = one(
      await orm
        .select()
        .from(label)
        .where(and(eq(label.workspaceId, w), eq(label.name, 'Web'))),
    );
    expect(area).toMatchObject({ isGroup: true, teamId: eng.id });
    expect(web).toMatchObject({ teamId: eng.id, parentId: area.id, color: '#3366aa' });

    // 4. A finished cycle.
    const first = one(
      await orm
        .select()
        .from(cycle)
        .where(and(eq(cycle.teamId, eng.id), eq(cycle.number, 1))),
    );
    expect([iso(first.startsAt), iso(first.endsAt), iso(first.completedAt)]).toEqual([
      at(3),
      at(17),
      at(17),
    ]);

    // 5. A project, its links and the comment on it written under its text.
    const atlas = one(
      await orm
        .select()
        .from(project)
        .where(and(eq(project.workspaceId, w), eq(project.name, 'Atlas'))),
    );
    expect(atlas).toMatchObject({
      summary: 'Atlas: a short summary',
      leadId: ben,
      status: 'started',
      startDate: at(5).slice(0, 10),
      targetDate: at(60).slice(0, 10),
    });
    expect(atlas.content).toMatch(/^# Atlas\n\nLonger text of the project\./);
    expect(atlas.content).toContain('- [Design notes](https://example.test/notes/1)');
    expect(atlas.content).toContain('Looks good.');
    expect(iso(atlas.createdAt)).toBe(at(4));

    // 6. A milestone.
    const alpha = one(
      await orm
        .select()
        .from(projectMilestone)
        .where(and(eq(projectMilestone.workspaceId, w), eq(projectMilestone.name, 'Alpha'))),
    );
    expect(alpha).toMatchObject({
      projectId: atlas.id,
      description: 'Alpha milestone\n\nNotes of Alpha',
      targetDate: at(30).slice(0, 10),
      sortOrder: 1,
    });

    // 7. A project update.
    const updates = await orm
      .select()
      .from(projectUpdate)
      .where(eq(projectUpdate.projectId, atlas.id));
    const second = one(updates.filter((u) => u.body.startsWith('Update 2 ')));
    expect(second).toMatchObject({ health: 'at_risk', authorId: ben });
    expect(iso(second.createdAt)).toBe(at(12));

    // 8. An issue with everything on it: identifier, people, dates, cycle, project, milestone, files.
    const outline = one(
      await orm
        .select()
        .from(issue)
        .where(and(eq(issue.teamId, eng.id), eq(issue.number, 1))),
    );
    const done = one(
      await orm.select().from(workflowState).where(eq(workflowState.id, outline.stateId)),
    );
    expect(done).toMatchObject({ name: 'Done', type: 'completed', position: 5 });
    expect(outline).toMatchObject({
      title: 'Outline the harvest board',
      priority: 0,
      estimate: 8,
      assigneeId: ada,
      creatorId: ben,
      parentId: null,
      archivedAt: null,
      cycleId: first.id,
      projectId: atlas.id,
      projectMilestoneId: alpha.id,
    });
    expect([iso(outline.createdAt), iso(outline.updatedAt), iso(outline.completedAt)]).toEqual([
      at(5),
      at(8),
      at(20),
    ]);
    const files = await orm.select().from(embeddedFile).where(eq(embeddedFile.ownerId, outline.id));
    expect(outline.description?.match(/embed:[0-9a-f-]{36}/g)?.sort()).toEqual(
      files.map((f) => `embed:${f.id}`).sort(),
    );
    expect(files.map((f) => `${f.sourceKey.split('/').pop()} ${f.status}`).sort()).toEqual([
      'demo.mp4 ready',
      'gone.png failed',
      'logo.svg ready',
      'pixel.png ready',
      'x.png ready',
    ]);

    // 9. A comment that was answered.
    const asked = one(
      await orm
        .select()
        .from(comment)
        .where(and(eq(comment.workspaceId, w), eq(comment.body, 'Is this still needed?'))),
    );
    expect(asked).toMatchObject({
      authorId: ben,
      resolvedBy: ada,
      parentId: null,
      deletedAt: null,
    });
    expect(iso(asked.resolvedAt)).toBe(at(22));

    // 10. A document of a team, with the comment on it under its text.
    const handbook = one(
      await orm
        .select()
        .from(document)
        .where(and(eq(document.workspaceId, w), eq(document.title, 'Engineering handbook'))),
    );
    expect(handbook).toMatchObject({ teamId: eng.id, createdBy: ada, updatedBy: ada });
    expect(handbook.body).toMatch(/^# Engineering handbook\n\nBody of the document\./);
    expect(handbook.body).toContain('Please add a section on releases.');
    expect([iso(handbook.createdAt), iso(handbook.updatedAt)]).toEqual([at(12), at(13)]);

    // And the people nobody matched: here, not able to sign in, never an administrator.
    const made = await orm
      .select({ email: member.email, role: member.role, off: member.deactivatedAt })
      .from(member)
      .where(and(eq(member.workspaceId, w), sql`${member.email} like '%@example.test'`));
    const byEmail = new Map(made.map((p) => [p.email, p]));
    for (const email of ['farah.haddad', 'jaspar.unal', 'eli.moreau'])
      expect(byEmail.get(`${email}@example.test`)).toMatchObject({
        role: 'member',
        off: expect.any(Date),
      });
  });

  it('a connected client gets a plain conflict for a new issue in a team that is being moved', async () => {
    const [eng] = await m.orm
      .select({ id: team.id })
      .from(team)
      .where(and(eq(team.workspaceId, m.w), eq(team.key, 'ENG')));
    const token = await makePersonalToken(m.db, m.fixture, {
      memberId: m.idOf('owner'),
      scopes: ['read', 'write'],
    });
    const client = await connectMcp(m.app.app, token.secret, { url: `${m.app.origin}/mcp` });
    const before = await m.db.pool.query('select count(*)::int as n from issue');
    const answer = await callTool(client, 'issue_create', {
      team: eng?.id,
      title: 'Too early',
      idempotency_key: crypto.randomUUID(),
    });
    await client.close();
    expect(answer).toMatchObject({
      isError: true,
      data: { error: 'team_moving', message: expect.stringContaining('moved') },
    });
    const after = await m.db.pool.query('select count(*)::int as n from issue');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('after the failures too, the key is nowhere', async () => {
    const key = m.fake.keys.owner;
    const path = `${m.base}/import/connection`;
    // A request the route does not take, one that is not JSON, and somebody who may not send it: each holds the key.
    expect((await m.call('owner', 'POST', path, { apiKey: key, extra: true })).status).toBe(400);
    expect((await m.call('owner', 'POST', path, `{"apiKey":"${key}"`)).status).toBe(400);
    expect((await m.call('member', 'POST', path, { apiKey: key })).status).toBe(403);
    expect((await m.call(null, 'POST', path, { apiKey: key })).status).toBe(401);
    // The source refuses it, and answers with what it was sent: the request and its headers, the key among them.
    m.fake.faults.intercept = () => ({ echo: { status: 401 } });
    expect((await m.call('owner', 'POST', path, { apiKey: key })).status).not.toBe(200);
    m.fake.faults.intercept = () => ({ echo: { status: 400 } });
    expect((await m.call('owner', 'POST', path, { apiKey: key })).status).not.toBe(200);
    // It breaks down in the middle of a run: the run is tried again and fails, and says so in the log.
    m.fake.faults.intercept = undefined;
    await m.connect();
    const started = await m.call('owner', 'POST', `${m.base}/import/runs`, {
      kind: 'dry_run',
      options: m.options(CHOSEN),
    });
    expect(started.status).toBe(201);
    const { id } = started.json<{ run: { id: string } }>().run;
    m.fake.faults.intercept = () => ({ echo: { status: 400, text: 'boom' } });
    let status = '';
    for (let i = 0; i < 12 && status !== 'failed'; i++) {
      await m.runner.pass();
      status = (await m.readRun(id)).run.status;
    }
    m.fake.faults.intercept = undefined;
    expect(status).toBe('failed');
    expect(m.logs.length).toBeGreaterThan(0);
    expect(await placesWithTheKey(m)).toEqual([]);
  }, 600_000);
});

describe.skipIf(!databaseUrl)('the whole move, two of the teams (Postgres)', () => {
  const database = useSharedDatabase();
  let m: Move;

  beforeAll(async () => {
    m = await startMove(database());
  });
  afterAll(async () => {
    await m.stop();
  });

  it('brings their things and nothing else, ends, and the key is nowhere', async () => {
    const { done } = await m.move(m.options(['team-eng', 'team-old']));
    const counts: Partial<ImportCounts> = done.report?.counts ?? {};
    const created = Object.fromEntries(
      Object.entries(counts)
        .filter(([kind]) => kind !== 'user')
        .map(([kind, n]) => [kind, n.create]),
    );
    expect(created).toEqual(SOME_CREATED);
    const keys = await m.db.pool.query(
      `select key from team where workspace_id = $1 and moving_from = 'linear' order by 1`,
      [m.w],
    );
    expect(keys.rows.map((r) => r.key)).toEqual(['ENG', 'OLD']);
    const issues = await m.db.pool.query(
      `select count(*)::int as n from external_ref where workspace_id = $1 and subject_type = 'issue'`,
      [m.w],
    );
    expect(issues.rows[0].n).toBe(SOME_CREATED.issue);
    expect(await placesWithTheKey(m)).toEqual([]);
  }, 600_000);
});
