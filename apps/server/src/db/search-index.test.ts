// The issue search index (full text over title and description, trigram over the title). Nothing is stored on the
// issue row: the indexes are built from one immutable SQL function, so these tests pin the function, the indexes and
// the absence of a stored vector.
import { MAX_DESCRIPTION_LENGTH } from '@torch/shared/mutations/issue';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { issueSearchVector } from '../search/vector.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[db/search-index.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('issue search index', () => {
  const getDb = useSharedDatabase();

  const scalar = async <T>(text: string, values: unknown[] = []): Promise<T> => {
    const { rows } = await getDb().pool.query<{ value: T }>(text, values);
    return (rows[0] as { value: T }).value;
  };

  it('pg_trgm is installed', async () => {
    const { rows } = await getDb().pool.query(
      "select extname from pg_extension where extname = 'pg_trgm'",
    );

    expect(rows).toHaveLength(1);
  });

  it('the function is immutable and parallel safe', async () => {
    const { rows } = await getDb().pool.query<{ provolatile: string; proparallel: string }>(
      "select provolatile, proparallel from pg_proc where proname = 'issue_search_vector'",
    );

    expect(rows).toEqual([{ provolatile: 'i', proparallel: 's' }]);
  });

  it('a title word weighs more than a description word', async () => {
    const rank = (title: string, description: string) =>
      scalar<number>(
        "select ts_rank(issue_search_vector($1, $2), to_tsquery('simple', 'needle')) as value",
        [title, description],
      );

    expect(await rank('needle', 'other')).toBeGreaterThan(await rank('other', 'needle'));
  });

  it('a description is cut at MAX_DESCRIPTION_LENGTH', async () => {
    const head = 'beforecut ';
    const filler = 'ab '.repeat((MAX_DESCRIPTION_LENGTH - head.length) / 3);
    const description = `${head}${filler}aftercut`;
    expect(description.length).toBe(MAX_DESCRIPTION_LENGTH + 'aftercut'.length);
    const found = (word: string) =>
      scalar<boolean>(
        "select issue_search_vector('title', $1) @@ to_tsquery('simple', $2) as value",
        [description, word],
      );

    expect(await found('beforecut')).toBe(true);
    expect(await found('aftercut')).toBe(false);
  });

  it('a 100,000-character description of distinct words saves', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    let description = '';
    for (let n = 0; description.length < MAX_DESCRIPTION_LENGTH; n++) description += `w${n} `;
    description = description.slice(0, MAX_DESCRIPTION_LENGTH);

    const result = await db.pool.query(
      `insert into issue (workspace_id, team_id, number, title, description, state_id, creator_id)
       values ($1, $2, 900, 'Long text', $3, $4, $5) returning id`,
      [f.workspaceId, f.teams.eng.id, description, f.states.eng.backlog.id, f.members.owner.id],
    );

    expect(result.rows).toHaveLength(1);
  });

  it('both indexes update at once, with no pending list', async () => {
    const { rows } = await getDb().pool.query<{ relname: string; reloptions: string[] }>(
      `select relname, reloptions from pg_class
       where relname in ('issue_search_vector_idx', 'issue_title_trgm_idx') order by relname`,
    );

    expect(rows.map((row) => [row.relname, row.reloptions])).toEqual([
      ['issue_search_vector_idx', ['fastupdate=off']],
      ['issue_title_trgm_idx', ['fastupdate=off']],
    ]);
  });

  it('the issue table has no tsvector column', async () => {
    const { rows } = await getDb().pool.query(
      `select column_name from information_schema.columns
       where table_name = 'issue' and (data_type = 'tsvector' or udt_name = 'tsvector')`,
    );

    expect(rows).toEqual([]);
  });

  it('plans use both indexes', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await db.pool.query(
      `insert into issue (workspace_id, team_id, number, title, description, state_id, creator_id)
       select $1, $2, 1000 + n, 'Plan issue ' || md5(n::text), 'filler ' || md5((n * 7)::text), $3, $4
       from generate_series(1, 1500) as n`,
      [f.workspaceId, f.teams.eng.id, f.states.eng.backlog.id, f.members.owner.id],
    );
    await db.pool.query('analyze issue');

    const plan = await db.orm.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const { rows } = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain select id from issue where ${issueSearchVector} @@ to_tsquery('simple', 'needle:*') or title ilike '%needle%'`,
      );
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    });

    expect(plan).toContain('issue_search_vector_idx');
    expect(plan).toContain('issue_title_trgm_idx');
  });
});
