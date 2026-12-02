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
    candidates: present([vector, piece, typo]),
    title: present([titleWords, piece]),
  };
}

/** True when the terms leave something to look for: a statement with nothing to match would only read the team. */
const hasPredicate = (terms: SearchTerms, scope: SearchScope): boolean => {
  const found = predicates(terms, scope);
  return found.identifier.length + found.candidates.length > 0;
};

/**
 * The search statement: the matching rows of the given teams, best first, at most `limit`; then, for those rows only,
 * the state and, for a hit that matched in the description alone, the headline. Exported for the plan test.
 * Order: the exact identifier, then the words or a piece of the title, then the rank of the text, then the newest,
 * then the id. A typo of the title only finds a row: it has no rank and comes last.
 */
export function buildSearchStatement(terms: SearchTerms, scope: SearchScope): SQL {
  const { query, identifier, vector, candidates, title } = predicates(terms, scope);
  const rank = query ? sql`ts_rank(${issueSearchVector}, ${query})` : sql`0::real`;
  const headline = query
    ? sql`case when page.by_identifier or page.by_title or not page.by_text then null else ts_headline('simple', translate(source.description, ${`${SNIPPET_OPEN}${SNIPPET_CLOSE}`}, ''), ${query}, ${`StartSel=${SNIPPET_OPEN}, StopSel=${SNIPPET_CLOSE}, MaxFragments=1, MaxWords=24, MinWords=10, ShortWord=0`}) end`
    : sql`null`;
  return sql`
    with page as (
      select ${issue.id} as id, ${issue.teamId} as team_id, ${issue.number} as number, ${issue.title} as title,
        ${issue.priority} as priority, ${issue.stateId} as state_id,
        ${issue.archivedAt} is not null as archived, ${issue.updatedAt} as updated_at,
        ${anyOf(identifier)} as by_identifier, ${anyOf(title)} as by_title, ${vector ?? sql`false`} as by_text,
        ${rank} as rank
      from ${issue}
      where ${issue.workspaceId} = ${scope.workspaceId}
        and ${inArray(issue.teamId, scope.teamIds)}
        ${scope.includeArchived ? sql`` : sql`and ${issue.archivedAt} is null`}
        and ${anyOf([...identifier, ...candidates])}
      order by by_identifier desc, by_title desc, rank desc, ${issue.updatedAt} desc, ${issue.id}
      limit ${scope.limit}
    )
    select page.id, page.team_id, page.number, page.title, page.priority, page.archived,
      to_char(page.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
      page.by_identifier, page.by_title, page.by_text,
      ${workflowState.name} as state_name, ${workflowState.type} as state_type, ${workflowState.color} as state_color,
      ${headline} as headline
    from page
    join ${workflowState} on ${workflowState.id} = page.state_id
    join ${issue} as source on source.id = page.id
    order by page.by_identifier desc, page.by_title desc, page.rank desc, page.updated_at desc, page.id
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
      snippet: match === 'description' && row.headline ? parseHeadline(row.headline) : null,
      updatedAt: row.updated_at,
    };
  });
  return { ok: true, value: { hits } };
}
