// Who sees what after a move. Every person of the small world asks every door for everything there is (`doors.ts`), and
// what each one reaches is held against what they read in the source, written here by hand. Beyond that there is only
// what the report named for them, team by team, and the few things that have no team at all, listed one by one below.
// Then the source and the workspace change, the import runs again, and everybody asks again.
import { team, teamMember } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOORS, type Door, type Reach, reachOf } from '../test/linear/doors.ts';
import { type Mark, markedWorld, type SourceTeam } from '../test/linear/marked.ts';
import { type Move, startMove, type Who } from '../test/linear/move.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

const CHOSEN = ['team-eng', 'team-ops', 'team-lab', 'team-old'];

/** A person as the source and the workspace know them, after a run. */
type Person = {
  /** The teams whose content they read in the source (of the ones brought over). */
  source: SourceTeam[];
  /** The teams the report said they will see here and do not see there. */
  named: SourceTeam[];
  /** Their standing in the source. */
  there: 'member' | 'guest' | 'none';
};

const teamsOf = (p: Person): SourceTeam[] => [...p.source, ...p.named].sort();

/** Whether this person reads this object in the source, or the report said they will see it. */
function mayReach(who: Who, person: Person, mark: Mark, door: Door | 'directory'): boolean {
  const { home } = mark;
  // Owners and administrators know the private teams by name (the team directory, and the report of an import).
  if (door === 'directory') return mark.kind === 'team' && (who === 'owner' || who === 'admin');
  if (Array.isArray(home)) return home.some((t) => teamsOf(person).includes(t));
  if (home === 'everyone') return person.there !== 'none';
  if (home === 'workspace') return person.there === 'member';
  if (home === 'personal') return who === 'owner';
  // The private initiative is named in the report, to who sees the team that leads it.
  return door === 'report' && mark.kind === 'initiative' && teamsOf(person).includes('ops');
}

/**
 * What a person reaches and did not read in the source, without a line of the report naming them for it. These are the
 * things with no team of their own: a public initiative and its updates and comments, the labels of the workspace (both
 * read by every member here), and a document of the workspace, which lives in the team the administrator chose for it.
 */
const INITIATIVE = [
  'cmt-ini-1',
  'cmt-iu-1',
  'ini-reliability',
  'iu-reliability-1',
  'lbl-bug',
  'lbl-customer',
];
const WORKSPACE_DOCUMENT = ['cmt-doc-2', 'doc-workspace'];

const marked = markedWorld();
const byToken = new Map(marked.marks.map((mark) => [mark.token, mark]));
const terms = marked.marks.filter((m) => m.kind === 'issue').map((m) => m.token);

const found = (reach: Reach, door: keyof Reach): Mark[] =>
  [...reach[door]].map((token) => byToken.get(token) as Mark);

/** The teams whose own content one door gave: an object shared between teams says nothing about which one. */
const teamsReached = (reach: Reach, door: keyof Reach): SourceTeam[] =>
  [
    ...new Set(
      found(reach, door).flatMap((mark) =>
        Array.isArray(mark.home) && mark.home.length === 1 ? mark.home : [],
      ),
    ),
  ].sort();

/** Everything this person reached and may not, by the source id of the object; the same object once. */
const beyond = (who: Who, person: Person, reach: Reach): string[] => {
  const out = new Set<string>();
  for (const door of [...DOORS, 'directory'] as const)
    for (const mark of found(reach, door))
      if (!mayReach(who, person, mark, door)) out.add(mark.externalId);
  return [...out].sort();
};

/** Each person, door by door: the teams reached equal the table, and nothing outside what they may reach. */
async function sweep(
  m: Move,
  table: Partial<Record<Who, Person>>,
  beyondExpected: Partial<Record<Who, string[]>>,
) {
  const reached = new Map<Who, Reach>();
  for (const [who, person] of Object.entries(table) as [Who, Person][]) {
    const reach = await reachOf(m, who, terms, marked.markOf);
    reached.set(who, reach);
    const admin = who === 'owner' || who === 'admin';
    const teams = teamsOf(person);
    for (const door of ['rest', 'sync', 'search', 'mcp', 'files'] as const)
      expect({ who, door, teams: teamsReached(reach, door) }).toEqual({ who, door, teams });
    // The report is for owners and administrators, and says nothing of the content of a team they do not see.
    expect({ who, door: 'report', teams: teamsReached(reach, 'report') }).toEqual({
      who,
      door: 'report',
      teams: admin ? teams : [],
    });
    expect({ who, beyond: beyond(who, person, reach) }).toEqual({
      who,
      beyond: beyondExpected[who] ?? [],
    });
    // Nobody reaches the personal document, the private initiative's own texts or a team that was not chosen.
    for (const door of DOORS)
      for (const mark of found(reach, door)) {
        expect(mark.externalId).not.toBe('doc-personal');
        expect(['iu-ops-1', 'cmt-ini-2']).not.toContain(mark.externalId);
        expect(mark.home).not.toEqual(['long']);
      }
  }
  return reached;
}

async function exposureOf(m: Move, runId: string): Promise<Record<string, string[]>> {
  const detail = await m.readRun(runId);
  return Object.fromEntries(
    (detail.report?.exposure ?? [])
      .filter((e) => e.extra.length > 0)
      .map((e) => [e.teamExternalId, e.extra.map((x) => x.memberId).sort()]),
  );
}
const idsIn = (m: Move, ...who: Who[]) => who.map((w) => m.idOf(w)).sort();

const guestsOfTheSource = (list: string[]) => list.filter((id) => !id.startsWith('lbl-'));

describe.skipIf(!databaseUrl)('who sees what after a move (Postgres)', () => {
  const database = useSharedDatabase();
  let m: Move;

  beforeAll(async () => {
    // A world of its own: a test changes it the way people change the source.
    m = await startMove(database(), markedWorld().world);
  });
  afterAll(async () => {
    await m.stop();
  });

  async function teamId(key: string): Promise<string> {
    const [row] = await m.orm
      .select({ id: team.id })
      .from(team)
      .where(and(eq(team.workspaceId, m.w), eq(team.key, key)));
    if (!row) throw new Error(`no team ${key}`);
    return row.id;
  }

  const ids = (...who: Who[]) => idsIn(m, ...who);

  it('after the first move: person by door', async () => {
    const { dry, done } = await m.move(m.options(CHOSEN));
    // The report names who will see a team here and does not there: the outsider in the public teams, and the guest of
    // the source, a member here, in the retired team.
    const named = { 'team-eng': ids('stranger'), 'team-old': ids('linearGuest', 'stranger') };
    expect(await exposureOf(m, dry.run.id)).toEqual(named);
    expect(await exposureOf(m, done.run.id)).toEqual(named);

    const reached = await sweep(
      m,
      {
        owner: { source: ['eng', 'lab', 'old', 'ops'], named: [], there: 'member' },
        admin: { source: ['eng', 'old'], named: [], there: 'member' },
        member: { source: ['eng', 'old'], named: [], there: 'member' },
        guest: { source: ['eng'], named: [], there: 'guest' },
        linearGuest: { source: ['eng'], named: ['old'], there: 'guest' },
        stranger: { source: [], named: ['eng', 'old'], there: 'none' },
      },
      {
        guest: [...WORKSPACE_DOCUMENT].sort(),
        // The labels of the workspace are read by the guests of the source too.
        linearGuest: [...guestsOfTheSource(INITIATIVE), ...WORKSPACE_DOCUMENT].sort(),
        stranger: [...INITIATIVE, ...WORKSPACE_DOCUMENT].sort(),
      },
    );

    // The doors are not mute: what the owner, who reads everything that came over, gets through each one.
    const owner = reached.get('owner') as Reach;
    const kinds = (door: keyof Reach) => [...new Set(found(owner, door).map((x) => x.kind))].sort();
    expect(Object.fromEntries(DOORS.map((door) => [door, kinds(door)]))).toEqual({
      rest: [
        'comment',
        'cycle',
        'document',
        'initiative',
        'initiative_update',
        'issue',
        'label',
        'milestone',
        'project',
        'project_update',
        'state',
        'template',
        'view',
      ],
      sync: ['comment', 'cycle', 'document', 'issue', 'label', 'link', 'state', 'team'],
      search: ['issue', 'state'],
      mcp: [
        'comment',
        'cycle',
        'issue',
        'label',
        'link',
        'milestone',
        'project',
        'project_update',
        'state',
        'team',
        'view',
      ],
      files: ['document', 'issue', 'project'],
      report: ['document', 'initiative', 'label', 'state', 'team', 'template', 'view'],
    });

    // What the owner reads there and finds nowhere here, each for a reason the report gives: the personal view of no
    // team is left out, and the comment longer than a comment may be is cut (its mark is at its end, in the file).
    const everywhere = new Set(
      DOORS.flatMap((door) => found(owner, door).map((x) => x.externalId)),
    );
    const sourceOwner: Person = {
      source: ['eng', 'lab', 'old', 'ops'],
      named: [],
      there: 'member',
    };
    const missing = marked.marks
      .filter((mark) => mayReach('owner', sourceOwner, mark, 'rest'))
      .filter((mark) => !everywhere.has(mark.externalId))
      .map((mark) => mark.externalId)
      .sort();
    expect({ missing }).toEqual({ missing: ['cmt-long', 'view-personal'] });
  }, 600_000);

  const labMembers = async () =>
    (
      await m.orm
        .select({ id: teamMember.memberId })
        .from(teamMember)
        .where(eq(teamMember.teamId, await teamId('LAB')))
    )
      .map((r) => r.id)
      .sort();

  it('after two more: somebody left a private team, a team turned private there, one was opened here', async () => {
    const eng = await teamId('ENG');
    const ops = await teamId('OPS');
    // Two people join. The next import puts them in the private teams the source has them in.
    await m.invite('farah', 'farah.haddad@example.test', [ops]);
    await m.invite('unal', 'jaspar.unal@example.test', [ops]);
    await m.move(m.options(CHOSEN));
    expect(await labMembers()).toEqual(ids('farah', 'owner'));

    const { world } = m.fake;
    // There: Farah leaves the lab, and the engineering team turns private.
    world.memberships = world.memberships.filter((x) => x.id !== 'mem-lab-farah');
    const engineering = world.teams.find((t) => t.id === 'team-eng');
    if (!engineering) throw new Error('no engineering team');
    Object.assign(engineering, {
      visibility: 'private',
      private: true,
      updatedAt: new Date().toISOString(),
    });
    // Here: the owner opens the operations team to the workspace.
    const opened = await m.call('owner', 'PATCH', `${m.base}/teams/${ops}`, { private: false });
    expect(opened.status).toBe(200);

    const { dry, done } = await m.move(m.options(CHOSEN));
    const named = {
      'team-ops': ids('admin', 'linearGuest', 'member', 'stranger'),
      'team-old': ids('linearGuest', 'stranger'),
      // The list is made before the write takes Farah out of the lab, so it names them once more: over, never under.
      'team-lab': ids('farah'),
    };
    expect(await exposureOf(m, dry.run.id)).toEqual(named);
    expect(await exposureOf(m, done.run.id)).toEqual(named);
    const [engNow] = await m.orm.select().from(team).where(eq(team.id, eng));
    const [opsNow] = await m.orm.select().from(team).where(eq(team.id, ops));
    expect([engNow?.private, opsNow?.private]).toEqual([true, false]);
    expect(await labMembers()).toEqual(ids('owner'));

    await sweep(
      m,
      {
        owner: { source: ['eng', 'lab', 'old', 'ops'], named: [], there: 'member' },
        admin: { source: ['eng', 'old'], named: ['ops'], there: 'member' },
        member: { source: ['eng', 'old'], named: ['ops'], there: 'member' },
        guest: { source: ['eng'], named: [], there: 'guest' },
        linearGuest: { source: ['eng'], named: ['old', 'ops'], there: 'guest' },
        stranger: { source: [], named: ['old', 'ops'], there: 'none' },
        farah: { source: ['old', 'ops'], named: [], there: 'member' },
        unal: { source: ['old', 'ops'], named: [], there: 'member' },
      },
      {
        // The workspace document stays in the team that turned private: who is not in it any more no longer reads it.
        guest: [...WORKSPACE_DOCUMENT].sort(),
        linearGuest: [...guestsOfTheSource(INITIATIVE), ...WORKSPACE_DOCUMENT].sort(),
        stranger: [...INITIATIVE].sort(),
      },
    );
  }, 600_000);
});

// Most people bring some teams first. What the chosen teams share with the others (a project, a relation, a parent, an
// initiative led by another team, the states and labels a sub-team takes from its parent) must neither stop the move nor
// bring anything of the others with it.
describe.skipIf(!databaseUrl).each([
  {
    left: 'the operations team and its lab',
    chosen: ['team-eng', 'team-old'],
    named: ['team-eng', 'team-old'],
    table: {
      owner: { source: ['eng', 'old'], named: [], there: 'member' },
      admin: { source: ['eng', 'old'], named: [], there: 'member' },
      member: { source: ['eng', 'old'], named: [], there: 'member' },
      guest: { source: ['eng'], named: [], there: 'guest' },
      linearGuest: { source: ['eng'], named: ['old'], there: 'guest' },
      stranger: { source: [], named: ['eng', 'old'], there: 'none' },
    },
    beyond: {
      guest: [...WORKSPACE_DOCUMENT].sort(),
      linearGuest: [...guestsOfTheSource(INITIATIVE), ...WORKSPACE_DOCUMENT].sort(),
      stranger: [...INITIATIVE, ...WORKSPACE_DOCUMENT].sort(),
    },
  },
  {
    left: 'the engineering team, which leads an initiative and holds a parent issue',
    chosen: ['team-ops', 'team-lab', 'team-old'],
    named: ['team-old'],
    table: {
      owner: { source: ['lab', 'old', 'ops'], named: [], there: 'member' },
      admin: { source: ['old'], named: [], there: 'member' },
      member: { source: ['old'], named: [], there: 'member' },
      guest: { source: [], named: [], there: 'guest' },
      linearGuest: { source: [], named: ['old'], there: 'guest' },
      stranger: { source: [], named: ['old'], there: 'none' },
    },
    // No team was picked for the documents of the workspace: none comes over.
    beyond: {
      linearGuest: guestsOfTheSource(INITIATIVE),
      stranger: INITIATIVE,
    },
  },
] as const)('who sees what after a move that leaves out $left (Postgres)', (choice) => {
  const database = useSharedDatabase();
  let m: Move;

  beforeAll(async () => {
    // A world of its own: a test changes it the way people change the source.
    m = await startMove(database(), markedWorld().world);
  });
  afterAll(async () => {
    await m.stop();
  });

  it('the move ends, person by door, and nothing of the others is stored', async () => {
    const { dry, done } = await m.move(m.options(choice.chosen));
    const expected = Object.fromEntries(
      choice.named.map((t) => [
        t,
        t === 'team-old' ? idsIn(m, 'linearGuest', 'stranger') : idsIn(m, 'stranger'),
      ]),
    );
    expect(await exposureOf(m, dry.run.id)).toEqual(expected);
    expect(await exposureOf(m, done.run.id)).toEqual(expected);

    await sweep(
      m,
      choice.table as unknown as Partial<Record<Who, Person>>,
      choice.beyond as Partial<Record<Who, string[]>>,
    );

    // In no table at all, not only behind the doors: a mark of a team that was left out.
    const taken = new Set(choice.chosen.map((id) => id.replace('team-', '')));
    const left = marked.marks.filter(
      (mark) => Array.isArray(mark.home) && !mark.home.some((t) => taken.has(t)),
    );
    expect(left.length).toBeGreaterThan(0);
    const tables = await m.db.pool.query<{ tablename: string }>(
      `select tablename from pg_tables where schemaname = 'public'`,
    );
    const stored: string[] = [];
    for (const { tablename } of tables.rows) {
      const rows = await m.db.pool.query<{ row: string }>(
        `select t::text as row from "${tablename}" t`,
      );
      const text = rows.rows.map((r) => r.row).join('\n');
      for (const mark of left)
        if (text.includes(mark.token)) stored.push(`${tablename}: ${mark.externalId}`);
    }
    expect(stored).toEqual([]);
  }, 600_000);
});
