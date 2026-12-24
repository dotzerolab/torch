// Issue search: one read, in one transaction with the permission read. The teams the person can see are decided first,
// with the shared rule (`canSearchIssues`), and the statement is filtered by exactly those teams, so there is a single
// definition of "can see". Terms reach the statement as bound parameters only (see terms.ts).
import { issue, team, workflowState } from '@torch/shared/db/schema';
import { canSearchIssues } from '@torch/shared/permissions';
import type {
  SearchHitDto,
  SearchMatch,
  SearchParams,
  SearchResultDto,
  SearchSnippet,
} from '@torch/shared/search';
import { eq, inArray, type SQL, sql } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { parseHeadline, SNIPPET_CLOSE, SNIPPET_OPEN } from './snippet.ts';
import { type SearchTerms, searchTerms } from './terms.ts';
import { issueSearchVector } from './vector.ts';

/** The longest one search may run. Past it the database cancels the statement and the route answers 503. */
export const SEARCH_STATEMENT_TIMEOUT_MS = 2000;
/** How close a typo must be to a word of the title, 0 to 1 (the extension's own default is 0.6). */
const WORD_SIMILARITY_THRESHOLD = '0.5';
/**
 * How many matches the second stage reads the text of. Past it the rows are the best by identifier, title and date, so
 * a broad query (a two-letter prefix) costs the same as a narrow one. Documented in docs/api/search.md.
 */
export const CANDIDATE_CAP = 200;
/** Characters of a description a snippet is cut from. A word past it is still found, but has no snippet. */
const SNIPPET_SOURCE_LENGTH = 20_000;
/** SQLSTATE of a statement cancelled by `statement_timeout`. */
const QUERY_CANCELED = '57014';

export type SearchResult = { ok: true; value: SearchResultDto } | Failure;

export type SearchScope = {
  workspaceId: string;
  /** The teams the person can see (and asked for): the only teams the statement reads. */
  teamIds: string[];
  includeArchived: boolean;
  limit: number;
  /** The visible team named by the key of an identifier such as `ENG-12`, if the query is one. */
  identifierTeamId: string | null;
  /** The team a bare number such as `12` is looked up in: the team the request asked for. */
  numberTeamId: string | null;
};

type Row = {
  id: string;
  team_id: string;
  number: number;
  title: string;
  priority: number;
  archived: boolean;
  updated_at: string;
  by_identifier: boolean;
  by_title: boolean;
  by_text: boolean;
  state_name: string;
  state_type: string;
  state_color: string | null;
  headline: string | null;
};

const anyOf = (conditions: SQL[]): SQL =>
  conditions.length === 0 ? sql`false` : sql`(${sql.join(conditions, sql` or `)})`;

/** The predicates a statement can hold for these terms. */
function predicates(terms: SearchTerms, scope: SearchScope) {
  const query = terms.tsquery === null ? null : sql`to_tsquery('simple', ${terms.tsquery})`;
  const identifier: SQL[] = [];
  if (terms.identifier && scope.identifierTeamId) {
    identifier.push(
      sql`(${issue.teamId} = ${scope.identifierTeamId} and ${issue.number} = ${terms.identifier.number})`,
    );
  }
  if (terms.digits !== null && scope.numberTeamId) {
    identifier.push(
      sql`(${issue.teamId} = ${scope.numberTeamId} and ${issue.number} = ${terms.digits})`,
    );
  }
  // The words of the query in the title or the description (one expression, so the GIN index answers it), a piece of
  // the title, and a typo of the title (trigram index). The title alone is asked only of the rows these found.
  const vector = query ? sql`${issueSearchVector} @@ ${query}` : null;
  const piece =
    terms.like !== null ? sql`${issue.title} ilike ${`%${terms.like}%`} escape '\\'` : null;
  const typo = terms.typo !== null ? sql`${terms.typo}::text <% ${issue.title}` : null;
  const titleWords = query ? sql`to_tsvector('simple', ${issue.title}) @@ ${query}` : null;
  const present = (list: (SQL | null)[]): SQL[] => list.filter((entry) => entry !== null);
  return {
    query,
    identifier,
    vector,
    /** What matches exactly: the issue named, the words, a piece of the title. */
    exact: [...identifier, ...present([vector, piece])],
    typo,
    title: present([titleWords, piece]),
  };
}

/**
 * The condition "this issue matches the text of the search": the issue named by an identifier, the words in the title or
 * the description, a piece of the title. The same predicates as the search statement, without the typo match (which only
 * fills a page and ranks last), as one SQL condition; null when the terms leave nothing to look for. A scan that narrows
 * by text (the MCP tools) uses it, so a text means the same thing there as in the search.
 */
export function exactMatch(terms: SearchTerms, scope: SearchScope): SQL | null {
  const { exact } = predicates(terms, scope);
  return exact.length === 0 ? null : anyOf(exact);
}

/** True when the terms leave something to look for: a statement with nothing to match would only read the team. */
const hasPredicate = (terms: SearchTerms, scope: SearchScope): boolean => {
  const found = predicates(terms, scope);
  return found.exact.length > 0 || found.typo !== null;
};

/**
 * The search statement, in two stages. The first reads the indexes only: the rows that match, with the keys that are cheap
 * to know (the identifier, the title, the date), the best `CANDIDATE_CAP` of them. The second reads the text of those
 * rows alone: it asks whether the words are in the text, ranks, orders and cuts to `limit`; then, for the page only, the
 * state and, for a hit that matched in the description alone, the headline of its first 20,000 characters. Exported for
 * the plan test.
 * Order: the exact identifier, then the words or a piece of the title, then the rank of the text, then the newest, then
 * the id. A typo of the title only finds a row: it has no rank and comes last.
 */
export function buildSearchStatement(terms: SearchTerms, scope: SearchScope): SQL {
  const { query, identifier, exact, typo, title } = predicates(terms, scope);
  const text = query
    ? {
        // `offset 0` stops the planner from flattening the subquery into the match and the rank, which would compute the
        // vector of the row twice.
        join: sql`cross join lateral (select issue_search_vector(source.title, source.description) as v offset 0) as vec`,
        match: sql`vec.v @@ ${query}`,
        rank: sql`ts_rank(vec.v, ${query})`,
      }
    : { join: sql``, match: sql`false`, rank: sql`0::real` };
  const headline = query
    ? sql`case when ranked.by_identifier or ranked.by_title or not ranked.by_text then null else ts_headline('simple', translate(left(body.description, ${SNIPPET_SOURCE_LENGTH}), ${`${SNIPPET_OPEN}${SNIPPET_CLOSE}`}, ''), ${query}, ${`StartSel=${SNIPPET_OPEN}, StopSel=${SNIPPET_CLOSE}, MaxFragments=1, MaxWords=24, MinWords=10, ShortWord=0`}) end`
    : sql`null`;
  // One query per way of matching, put together: each can be answered by its own index with nothing left to check on the
  // row. An OR of them in one WHERE would be checked again on every row the index found, and the check of the words
  // reads the whole description.
  const where = sql`${issue.workspaceId} = ${scope.workspaceId} and ${inArray(issue.teamId, scope.teamIds)} ${
    scope.includeArchived ? sql`` : sql`and ${issue.archivedAt} is null`
  }`;
  const armOf = (arm: SQL) => sql`select ${issue.id} as id from ${issue} where ${where} and ${arm}`;
  const found =
    exact.length > 0
      ? sql.join(exact.map(armOf), sql` union `)
      : sql`select null::uuid as id where false`;
  // A typo of the title ranks below every exact match, so it can only reach the page when the exact matches do not fill
  // it: it is looked for only then, and only its newest `CANDIDATE_CAP` rows can be among the candidates. Titles that
  // all look alike would otherwise match every row on every search.
  const matched = typo
    ? sql`select id from exact union (select ${issue.id} as id from ${issue} where ${where} and ${typo} and (select count(*) from exact) < ${scope.limit} order by ${issue.updatedAt} desc, ${issue.id} limit ${CANDIDATE_CAP})`
    : sql`select id from exact`;
  return sql`
    with exact as (${found}),
    matched as (${matched}),
    candidates as (
      select ${issue.id} as id, ${issue.teamId} as team_id, ${issue.number} as number, ${issue.title} as title,
        ${issue.priority} as priority, ${issue.stateId} as state_id,
        ${issue.archivedAt} is not null as archived, ${issue.updatedAt} as updated_at,
        ${anyOf(identifier)} as by_identifier, ${anyOf(title)} as by_title
      from ${issue}
      join matched on matched.id = ${issue.id}
      order by by_identifier desc, by_title desc, ${issue.updatedAt} desc, ${issue.id}
      limit ${CANDIDATE_CAP}
    ), ranked as (
      select candidates.*, ${text.match} as by_text, ${text.rank} as rank
      from candidates
      join ${issue} as source on source.id = candidates.id
      ${text.join}
      order by candidates.by_identifier desc, candidates.by_title desc, rank desc, candidates.updated_at desc, candidates.id
      limit ${scope.limit}
    )
    select ranked.id, ranked.team_id, ranked.number, ranked.title, ranked.priority, ranked.archived,
      to_char(ranked.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
      ranked.by_identifier, ranked.by_title, ranked.by_text,
      ${workflowState.name} as state_name, ${workflowState.type} as state_type, ${workflowState.color} as state_color,
      ${headline} as headline
    from ranked
    join ${workflowState} on ${workflowState.id} = ranked.state_id
    join ${issue} as body on body.id = ranked.id
    order by ranked.by_identifier desc, ranked.by_title desc, ranked.rank desc, ranked.updated_at desc, ranked.id
  `;
}

export type SearchOptions = {
  /** Tests lower it; the route never does. */
  statementTimeoutMs?: number;
};

export async function searchIssues(
  orm: Orm,
  requested: ClientActor,
  params: SearchParams,
  options: SearchOptions = {},
): Promise<SearchResult> {
  const timeout = options.statementTimeoutMs ?? SEARCH_STATEMENT_TIMEOUT_MS;
  try {
    return await orm.transaction((tx) => run(tx, requested, params, timeout), {
      accessMode: 'read only',
    });
  } catch (error) {
    // The message of a database error holds the statement and its parameters: never forward or log it.
    if (databaseErrorInfo(error).code === QUERY_CANCELED) return refuse('search_timeout', 503);
    throw error;
  }
}

/** The snippet of a headline, or null when it marks nothing (the words are past the part of the text it reads). */
function snippetOf(headline: string): SearchSnippet | null {
  const snippet = parseHeadline(headline);
  return snippet.marks.length > 0 ? snippet : null;
}

async function run(
  tx: Tx,
  requested: ClientActor,
  params: SearchParams,
  timeoutMs: number,
): Promise<SearchResult> {
  // First, so the permission reads are bounded too, and so one slow search cannot hold a connection.
  await tx.execute(
    sql`select set_config('statement_timeout', ${String(timeoutMs)}, true), set_config('pg_trgm.word_similarity_threshold', ${WORD_SIMILARITY_THRESHOLD}, true)`,
  );
  const actor = await currentActor(tx, requested);
  if (!actor) return refuse('unauthenticated', 401);

  const teams = await tx
    .select({ id: team.id, workspaceId: team.workspaceId, private: team.private, key: team.key })
    .from(team)
    .where(eq(team.workspaceId, actor.workspaceId));
  const visible = teams.filter((access) => canSearchIssues(actor, access));
  let scope = visible;
  if (params.teamId !== undefined) {
    // A team that is not in the list is the same answer whether it exists or not.
    scope = visible.filter((access) => access.id === params.teamId);
    if (scope.length === 0) return refuse('not_found', 404);
  }
  if (scope.length === 0) return { ok: true, value: { hits: [] } };

  const terms = searchTerms(params.q);
  const statementScope: SearchScope = {
    workspaceId: actor.workspaceId,
    teamIds: scope.map((access) => access.id),
    includeArchived: params.includeArchived,
    limit: params.limit,
    identifierTeamId: terms.identifier
      ? (scope.find((access) => access.key === terms.identifier?.key)?.id ?? null)
      : null,
    numberTeamId: params.teamId ?? null,
  };
  if (!hasPredicate(terms, statementScope)) return { ok: true, value: { hits: [] } };

  const keyOf = new Map(scope.map((access) => [access.id, access.key]));
  const { rows } = await tx.execute<Row>(buildSearchStatement(terms, statementScope));
  const hits = rows.map((row): SearchHitDto => {
    // A hit found only by a typo of the title is a title hit: it has no words in the text to show.
    const match: SearchMatch = row.by_identifier
      ? 'identifier'
      : row.by_title || !row.by_text
        ? 'title'
        : 'description';
    return {
      kind: 'issue',
      id: row.id,
      teamId: row.team_id,
      identifier: `${keyOf.get(row.team_id) ?? ''}-${row.number}`,
      title: row.title,
      priority: row.priority,
      archived: row.archived,
      state: { name: row.state_name, type: row.state_type, color: row.state_color },
      match,
      snippet: match === 'description' && row.headline ? snippetOf(row.headline) : null,
      updatedAt: row.updated_at,
    };
  });
  return { ok: true, value: { hits } };
}
