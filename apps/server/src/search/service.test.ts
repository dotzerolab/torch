import { member, team, teamMember, workflowState } from '@torch/shared/db/schema';
import { defaultWorkflowStates } from '@torch/shared/db/workflow-defaults';
import { type SearchHitDto, searchParams } from '@torch/shared/search';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture, type WorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { buildSearchStatement, CANDIDATE_CAP, searchIssues } from './service.ts';
import { searchTerms } from './terms.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[search/service.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

/** The success of a call, or a test failure that names the refusal. */
function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

const DESCRIPTION = 'quokka migration notes';

describe.skipIf(!databaseUrl)('issue search service', () => {
  const getDb = useSharedDatabase();

  /** A public team whose only member is the owner. */
  async function ownerOnlyTeam(f: WorkspaceFixture) {
    const db = getDb();
    const [created] = await db.orm
      .insert(team)
      .values({ workspaceId: f.workspaceId, key: 'SOLO', name: 'Solo' })
      .returning();
    if (!created) throw new Error('team insert returned no row');
    await db.orm.insert(workflowState).values(
      defaultWorkflowStates().map((state) => ({
        workspaceId: f.workspaceId,
        teamId: created.id,
        ...state,
      })),
    );
    await db.orm
      .insert(teamMember)
      .values({ workspaceId: f.workspaceId, teamId: created.id, memberId: f.members.owner.id });
    return created;
  }

  /**
   * The shared world: every team holds an issue titled `Zebrafish plan` with the description `quokka migration notes`.
   * Everybody is in the public team, the owner and the member are in the private one, the owner alone is in the
   * owner-only public team. A second workspace holds one such issue too.
   */
  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const solo = await ownerOnlyTeam(f);
    const issue = (teamId: string, title = 'Zebrafish plan', description = DESCRIPTION) =>
      makeIssue(db, f, teamId, title, { description });
    const eng = await issue(f.teams.eng.id);
    const ops = await issue(f.teams.ops.id);
    const alone = await issue(solo.id);
    const other = await createWorkspaceFixture(db.orm);
    const foreign = await makeIssue(db, other, other.teams.eng.id, 'Zebrafish plan', {
      description: DESCRIPTION,
    });
    const archive = (id: string) =>
      db.pool.query('update issue set archived_at = now() where id = $1', [id]);
    const search = async (who: Who, q: string, over: Record<string, string> = {}) =>
      searchIssues(db.orm, await actorOf(db, f, who), searchParams.parse({ q, ...over }));
    const hits = async (who: Who, q: string, over: Record<string, string> = {}) =>
      got(await search(who, q, over)).value.hits;
    const ids = (list: SearchHitDto[]) => list.map((hit) => hit.identifier);
    return { db, f, solo, eng, ops, alone, other, foreign, issue, archive, search, hits, ids };
  }

  describe('matching', () => {
    it('finds an issue by a word of its title, with the contract of a hit', async () => {
      const { f, eng, hits } = await world();

      const [hit, ...rest] = await hits('owner', 'zebrafish', { teamId: f.teams.eng.id });

      expect(rest).toEqual([]);
      expect(hit).toEqual({
        kind: 'issue',
        id: eng.id,
        teamId: f.teams.eng.id,
        identifier: 'ENG-4',
        title: 'Zebrafish plan',
        priority: 0,
        archived: false,
        state: { name: expect.any(String), type: expect.any(String), color: expect.any(String) },
        match: 'title',
        snippet: null,
        updatedAt: eng.updatedAt.toISOString(),
      });
    });

    it('finds an issue by a word of its description and marks the word in a snippet', async () => {
      const { f, hits } = await world();

      const [hit] = await hits('owner', 'quokka', { teamId: f.teams.eng.id });

      expect(hit?.match).toBe('description');
      expect(hit?.snippet).toEqual({ text: DESCRIPTION, marks: [[0, 6]] });
    });

    it('matches the start of a word, a piece inside the title and a typo of four letters or more', async () => {
      const { f, hits } = await world();
      const find = async (q: string) =>
        (await hits('owner', q, { teamId: f.teams.eng.id })).map((hit) => hit.title);

      expect(await find('zebra')).toEqual(['Zebrafish plan']);
      expect(await find('brafi')).toEqual(['Zebrafish plan']);
      expect(await find('zebrafich')).toEqual(['Zebrafish plan']);
      expect(await find('Zebrafish PLAN')).toEqual(['Zebrafish plan']);
      expect(await find('unicorn')).toEqual([]);
    });

    it('puts a typo of the title after every exact match, and looks for it only when the exact ones leave room', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Zebrafisch trip', '');

      const room = await hits('owner', 'zebrafish', { teamId: f.teams.eng.id, limit: '5' });
      const full = await hits('owner', 'zebrafish', { teamId: f.teams.eng.id, limit: '1' });

      expect(room.map((hit) => hit.title)).toEqual(['Zebrafish plan', 'Zebrafisch trip']);
      expect(full.map((hit) => hit.title)).toEqual(['Zebrafish plan']);
    });

    it('puts the issue of an identifier first', async () => {
      const { hits } = await world();

      const found = await hits('owner', 'ENG-1');

      expect(found[0]?.identifier).toBe('ENG-1');
      expect(found[0]?.match).toBe('identifier');
    });

    it('matches a bare number inside the team when a team is given, and never without one', async () => {
      const { db, f, hits, ids } = await world();
      await db.pool.query(
        `insert into issue (workspace_id, team_id, number, title, state_id, creator_id)
         values ($1, $2, 12, 'Twelfth thing', $3, $4)`,
        [f.workspaceId, f.teams.eng.id, f.states.eng.backlog.id, f.members.owner.id],
      );

      const inTeam = await hits('owner', '12', { teamId: f.teams.eng.id });
      const everywhere = await hits('owner', '12');

      expect(inTeam[0]?.identifier).toBe('ENG-12');
      expect(inTeam[0]?.match).toBe('identifier');
      expect(ids(everywhere)).not.toContain('ENG-12');
    });

    it('ranks a title hit above a description-only hit', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Sighting log', 'a narwhal was seen');
      await issue(f.teams.eng.id, 'Narwhal sighting', '');

      const found = await hits('owner', 'narwhal', { teamId: f.teams.eng.id });

      expect(found.map((hit) => hit.title)).toEqual(['Narwhal sighting', 'Sighting log']);
      expect(found.map((hit) => hit.match)).toEqual(['title', 'description']);
    });

    it('keeps a stable order for equal hits (newest first, then id)', async () => {
      const { db, f, issue, hits } = await world();
      const a = await issue(f.teams.eng.id, 'Tiebreak item', '');
      const b = await issue(f.teams.eng.id, 'Tiebreak item', '');
      await db.pool.query(
        "update issue set updated_at = '2026-01-01T00:00:00Z' where id = any($1::uuid[])",
        [[a.id, b.id]],
      );

      const first = await hits('owner', 'tiebreak', { teamId: f.teams.eng.id });
      const second = await hits('owner', 'tiebreak', { teamId: f.teams.eng.id });

      expect(first.map((hit) => hit.id)).toEqual([a.id, b.id].sort());
      expect(second.map((hit) => hit.id)).toEqual(first.map((hit) => hit.id));
    });

    it('applies the limit', async () => {
      const { f, issue, hits } = await world();
      for (let n = 0; n < 3; n++) await issue(f.teams.eng.id, `Limit item ${n}`, '');

      expect(await hits('owner', 'limit item', { limit: '2' })).toHaveLength(2);
      expect(await hits('owner', 'limit item')).toHaveLength(3);
    });
  });

  describe('who sees what', () => {
    it('shows each role the issues of the teams it can see, and only those', async () => {
      const { hits, ids } = await world();

      expect(ids(await hits('owner', 'zebrafish')).sort()).toEqual(['ENG-4', 'OPS-4', 'SOLO-1']);
      expect(ids(await hits('admin', 'zebrafish')).sort()).toEqual(['ENG-4', 'SOLO-1']);
      expect(ids(await hits('member', 'zebrafish')).sort()).toEqual(['ENG-4', 'OPS-4', 'SOLO-1']);
      expect(ids(await hits('guest', 'zebrafish'))).toEqual(['ENG-4']);
    });

    it('refuses a team the actor cannot see with the answer of an unknown id', async () => {
      const { f, search } = await world();
      const unknown = '99999999-9999-4999-8999-999999999999';

      const hidden = await search('admin', 'zebrafish', { teamId: f.teams.ops.id });
      const missing = await search('admin', 'zebrafish', { teamId: unknown });
      const guest = await search('guest', 'zebrafish', { teamId: f.teams.ops.id });

      expect(hidden).toEqual({ ok: false, code: 'not_found', status: 404 });
      expect(hidden).toEqual(missing);
      expect(guest).toEqual(missing);
    });

    it('stops showing a private team to a member who was removed from it, on the next request', async () => {
      const { db, f, hits, ids } = await world();
      expect(ids(await hits('member', 'zebrafish'))).toContain('OPS-4');

      await db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, f.teams.ops.id), eq(teamMember.memberId, f.members.member.id)),
        );

      expect(ids(await hits('member', 'zebrafish')).sort()).toEqual(['ENG-4', 'SOLO-1']);
    });

    it('stops answering a person who was deactivated', async () => {
      const { db, f } = await world();
      const actor = await actorOf(db, f, 'member');
      await db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, f.members.member.id));

      const result = await searchIssues(db.orm, actor, searchParams.parse({ q: 'zebrafish' }));

      expect(result).toMatchObject({ ok: false, status: 401 });
    });

    it('adds archived issues of visible teams only, never those of a private team to an admin', async () => {
      const { f, solo, issue, archive, hits, ids } = await world();
      for (const teamId of [f.teams.eng.id, f.teams.ops.id, solo.id]) {
        await archive((await issue(teamId, 'Zebrafish retired')).id);
      }

      const plain = await hits('admin', 'zebrafish');
      const wide = await hits('admin', 'zebrafish', { includeArchived: 'true' });
      const ownerWide = await hits('owner', 'zebrafish', { includeArchived: 'true' });

      expect(ids(plain).sort()).toEqual(['ENG-4', 'SOLO-1']);
      expect(ids(wide).sort()).toEqual(['ENG-4', 'ENG-5', 'SOLO-1', 'SOLO-2']);
      expect(wide.filter((hit) => hit.archived).map((hit) => hit.title)).toEqual([
        'Zebrafish retired',
        'Zebrafish retired',
      ]);
      expect(ownerWide).toHaveLength(6);
    });

    it('never shows the issue of another workspace, to anybody', async () => {
      const { foreign, other, hits, search } = await world();

      for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
        const found = await hits(who, 'zebrafish', { includeArchived: 'true' });
        expect(found.map((hit) => hit.id)).not.toContain(foreign.id);
      }
      expect(await search('owner', 'zebrafish', { teamId: other.teams.eng.id })).toEqual({
        ok: false,
        code: 'not_found',
        status: 404,
      });
    });

    it('answers no hits when the person sees no team', async () => {
      const { db, f, search } = await world();
      await db.orm.delete(teamMember).where(eq(teamMember.memberId, f.members.guest.id));

      expect(got(await search('guest', 'zebrafish')).value).toEqual({ hits: [] });
    });
  });

  describe('text a person may type', () => {
    const HOSTILE = [
      'a & b | !c:*',
      '%%%',
      '_',
      '\\',
      "'; drop table issue; --",
      'a\u0000b',
      '(((',
      'x'.repeat(200),
      '😀😀😀😀',
      'perché 100% _sure_',
      '"quoted"',
      '<-> & ()',
      'foo:*:*',
    ];

    it.each(HOSTILE.map((q) => [JSON.stringify(q).slice(0, 40), q]))(
      'answers %s without an error',
      async (_label, q) => {
        const { db, f } = await world();
        const actor = await actorOf(db, f, 'owner');

        // Straight to the service, past the contract: a single character must be as harmless as a long text.
        const result = await searchIssues(db.orm, actor, {
          q: q as string,
          includeArchived: false,
          limit: 20,
        });

        expect(result.ok).toBe(true);
      },
    );

    it('finds nothing for text made only of emoji', async () => {
      const { hits } = await world();

      expect(await hits('owner', '😀😀')).toEqual([]);
    });

    it('reads a percent sign and an underscore as themselves, never as a pattern', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'x%y', '');
      await issue(f.teams.eng.id, 'x_y', '');
      await issue(f.teams.eng.id, 'xay', '');

      const percent = await hits('owner', 'x%y', { teamId: f.teams.eng.id });
      const underscore = await hits('owner', 'x_y', { teamId: f.teams.eng.id });

      expect(percent.map((hit) => hit.title).sort()).toEqual(['x%y', 'x_y']);
      expect(underscore.map((hit) => hit.title).sort()).toEqual(['x%y', 'x_y']);
    });
  });

  describe('snippets', () => {
    it('returns markup of a description as plain text, with marks on the word only', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Markup case', '<script>alert(1)</script> quokka');

      const found = (await hits('owner', 'quokka', { teamId: f.teams.eng.id })).find(
        (hit) => hit.title === 'Markup case',
      );
      const snippet = found?.snippet;

      expect(snippet?.text).toContain('quokka');
      expect(snippet?.marks.map(([start, end]) => snippet.text.slice(start, end))).toEqual([
        'quokka',
      ]);
    });

    it('counts offsets in UTF-16 units after an accent and an emoji', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Offsets case', 'é😀 quokka');

      const found = (await hits('owner', 'quokka', { teamId: f.teams.eng.id })).find(
        (hit) => hit.title === 'Offsets case',
      );

      expect(found?.snippet?.text).toBe('é😀 quokka');
      expect(found?.snippet?.marks).toEqual([[4, 10]]);
    });

    it('drops a forged marker character from the source of a snippet', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Forged case', 'fake \u0002mark\u0003 then quokka');

      const found = (await hits('owner', 'quokka', { teamId: f.teams.eng.id })).find(
        (hit) => hit.title === 'Forged case',
      );
      const snippet = found?.snippet;

      expect(snippet?.text).toBe('fake mark then quokka');
      expect(snippet?.marks.map(([start, end]) => snippet.text.slice(start, end))).toEqual([
        'quokka',
      ]);
    });

    it('has a snippet when words are split between title and description, and none for a title hit', async () => {
      const { f, hits } = await world();

      const [split] = await hits('owner', 'zebrafish quokka', { teamId: f.teams.eng.id });
      const [title] = await hits('owner', 'zebrafish', { teamId: f.teams.eng.id });

      expect(split?.match).toBe('description');
      expect(split?.snippet?.text).toBe(DESCRIPTION);
      expect(title?.match).toBe('title');
      expect(title?.snippet).toBeNull();
    });

    it('finds a word past the 20,000 characters a snippet reads, and gives no snippet for it', async () => {
      const { f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Long case', `${'filler '.repeat(4000)}farawayword`);

      const [hit] = await hits('owner', 'farawayword', { teamId: f.teams.eng.id });

      expect(hit?.title).toBe('Long case');
      expect(hit?.match).toBe('description');
      expect(hit?.snippet).toBeNull();
    });

    it('carries nothing of the issue but the contract (no description, no vector)', async () => {
      const { hits } = await world();

      const [hit] = await hits('owner', 'zebrafish');

      expect(Object.keys(hit ?? {}).sort()).toEqual(
        [
          'archived',
          'id',
          'identifier',
          'kind',
          'match',
          'priority',
          'snippet',
          'state',
          'teamId',
          'title',
          'updatedAt',
        ].sort(),
      );
    });
  });

  describe('a broad query', () => {
    it('still puts the identifier and the title hits before more description hits than the candidate cap', async () => {
      const { db, f, issue, hits } = await world();
      await issue(f.teams.eng.id, 'Eng 1 title hit', '');
      // Newer than the title hit, and more of them than the second stage reads.
      await db.pool.query(
        `insert into issue (workspace_id, team_id, number, title, description, state_id, creator_id)
         select $1, $2, 2000 + n, 'Unrelated ' || n, 'eng 1 notes ' || n, $3, $4
         from generate_series(1, ${CANDIDATE_CAP + 50}) as n`,
        [f.workspaceId, f.teams.eng.id, f.states.eng.backlog.id, f.members.owner.id],
      );

      const found = await hits('owner', 'eng-1', { teamId: f.teams.eng.id, limit: '50' });

      expect(found).toHaveLength(50);
      expect(found[0]?.identifier).toBe('ENG-1');
      expect(found[0]?.match).toBe('identifier');
      expect(found[1]?.title).toBe('Eng 1 title hit');
      expect(found[1]?.match).toBe('title');
      expect(found.slice(2).every((hit) => hit.match === 'description')).toBe(true);
    });
  });

  describe('the statement', () => {
    it('is index-driven: the plan uses the full-text and the trigram index', async () => {
      const { db, f, solo } = await world();
      // Several teams, as in a real workspace: a team filter that keeps every row would make a plain scan the cheaper plan.
      const [soloState] = (
        await db.pool.query<{ id: string }>(
          "select id from workflow_state where team_id = $1 and type = 'backlog'",
          [solo.id],
        )
      ).rows;
      for (const [teamId, stateId] of [
        [f.teams.eng.id, f.states.eng.backlog.id],
        [f.teams.ops.id, f.states.ops.backlog.id],
        [solo.id, soloState?.id],
      ]) {
        await db.pool.query(
          `insert into issue (workspace_id, team_id, number, title, description, state_id, creator_id)
           select $1, $2, 1000 + n, 'Plan issue ' || md5(n::text), 'filler ' || md5((n * 7)::text), $3, $4
           from generate_series(1, 2000) as n`,
          [f.workspaceId, teamId, stateId, f.members.owner.id],
        );
      }
      await db.pool.query('analyze issue');
      const statement = buildSearchStatement(searchTerms('needle'), {
        workspaceId: f.workspaceId,
        teamIds: [f.teams.eng.id],
        includeArchived: false,
        limit: 20,
        identifierTeamId: null,
        numberTeamId: null,
      });

      const plan = await db.orm.transaction(async (tx) => {
        await tx.execute(sql`set local enable_seqscan = off`);
        const { rows } = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${statement}`);
        return rows.map((row) => row['QUERY PLAN']).join('\n');
      });

      expect(plan).toContain('issue_search_vector_idx');
      expect(plan).toContain('issue_title_trgm_idx');
    });

    it('computes the search vector of a candidate once, for the match and the rank', async () => {
      const { db, f } = await world();
      const statement = buildSearchStatement(searchTerms('needle'), {
        workspaceId: f.workspaceId,
        teamIds: [f.teams.eng.id],
        includeArchived: false,
        limit: 20,
        identifierTeamId: null,
        numberTeamId: null,
      });

      const plan = await db.orm.transaction(async (tx) => {
        const { rows } = await tx.execute<{ 'QUERY PLAN': string }>(
          sql`explain (verbose, costs off) ${statement}`,
        );
        return rows.map((row) => row['QUERY PLAN']).join('\n');
      });

      // Verbose output writes the function body out. A node that outputs the vector alone computes it once and hands it
      // to the match and the rank; a flattened subquery has no such node and writes the vector into both.
      expect(plan).toMatch(/Output: \(setweight\(to_tsvector\([^\n]*COALESCE\(source\.title/);
    });
  });
});
