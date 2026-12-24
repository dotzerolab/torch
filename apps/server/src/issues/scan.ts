// Scanning issues with a view filter, for the tools that list by filter (`issue_search`, `view_run`). The visibility is
// in the statement: only the issues of the teams the person can see (`canSeeTeam`, the rule of every other read) are
// ever selected, and a filter can only narrow that set, so a label, cycle or project of a team the person cannot see
// names nothing they can reach. A cursor is untrusted text: its shape is checked, and it only says where in the order to
// go on, never what may be read.
//
// Each key of a view filter has one clause below, and `matchesFilter` (packages/shared/src/views-match.ts) has the same
// rule in code: the agreement test runs both on the same data. A new key without a clause fails to compile.
import { decodeCursor, encodeCursor } from '@torch/mcp';
import { type IssueRow, issue, issueLabel, team, workflowState } from '@torch/shared/db/schema';
import { canSeeTeam } from '@torch/shared/permissions';
import { MAX_QUERY_LENGTH } from '@torch/shared/search';
import { type ViewFilter, viewFilterSchema } from '@torch/shared/views';
import { addDays } from '@torch/shared/views-match';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { exactMatch, SEARCH_STATEMENT_TIMEOUT_MS } from '../search/service.ts';
import { searchTerms } from '../search/terms.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';
import { isUuid } from '../util/uuid.ts';
import { type Failure, refuse } from './update-issue.ts';

export type ScanInput = {
  filter: ViewFilter;
  /** Only this team (a team the person cannot see is `not_found`, like one that is not there). */
  teamId?: string;
  /** Text of the search (words of the title or description, a piece of the title, an identifier). */
  q?: string;
  includeArchived?: boolean;
  /** The person's day, `YYYY-MM-DD`: what `overdue` and `week` are measured from. */
  today: string;
  /** 1 to 500: the tools offer 100 at most. */
  limit: number;
  cursor?: string;
};

export type ScanResult =
  | { ok: true; value: { items: IssueRow[]; nextCursor: string | null } }
  | Failure;

export const MAX_SCAN_LIMIT = 500;

export type ScanContext = { meId: string; today: string; workspaceId: string };

const doneStates = (ctx: ScanContext) =>
  sql`select ${workflowState.id} from ${workflowState} where ${workflowState.workspaceId} = ${ctx.workspaceId} and ${workflowState.type} in ('completed', 'canceled')`;

/** An id column against ids and the word for "none": `none` is a null column, any other value an id. */
const idsOrNone = (column: SQL | ReturnType<typeof sql>, values: readonly string[]): SQL => {
  const ids = values.filter((value) => value !== 'none');
  const parts: SQL[] = [];
  if (ids.length > 0) parts.push(inArray(column as never, ids));
  if (values.includes('none')) parts.push(sql`${column} is null`);
  return sql`(${sql.join(parts, sql` or `)})`;
};

const resolveMe = (values: readonly string[], meId: string) =>
  values.map((value) => (value === 'me' ? meId : value));

export const FILTER_SQL: {
  [K in keyof Required<ViewFilter>]: (value: NonNullable<ViewFilter[K]>, ctx: ScanContext) => SQL;
} = {
  state: (value) => inArray(issue.stateId, value),
  stateType: (value, ctx) =>
    sql`${issue.stateId} in (select ${workflowState.id} from ${workflowState} where ${workflowState.workspaceId} = ${ctx.workspaceId} and ${inArray(workflowState.type, value)})`,
  assignee: (value, ctx) => {
    const parts: SQL[] = [];
    const ids = resolveMe(
      value.filter((entry) => entry !== 'none'),
      ctx.meId,
    );
    if (ids.length > 0) parts.push(inArray(issue.assigneeId, ids));
    if (value.includes('none')) parts.push(isNull(issue.assigneeId));
    return sql`(${sql.join(parts, sql` or `)})`;
  },
  creator: (value, ctx) => inArray(issue.creatorId, resolveMe(value, ctx.meId)),
  priority: (value) => inArray(issue.priority, value),
  label: (value) =>
    sql`exists (select 1 from ${issueLabel} where ${issueLabel.issueId} = ${issue.id} and ${inArray(issueLabel.labelId, value)})`,
  due: (value, ctx) => {
    const parts: SQL[] = [];
    if (value.includes('none')) parts.push(isNull(issue.dueDate));
    if (value.includes('overdue')) {
      parts.push(
        sql`(${issue.dueDate} < ${ctx.today}::date and ${issue.stateId} not in (${doneStates(ctx)}))`,
      );
    }
    if (value.includes('week')) {
      parts.push(
        sql`(${issue.dueDate} >= ${ctx.today}::date and ${issue.dueDate} <= ${addDays(ctx.today, 6)}::date)`,
      );
    }
    return sql`(${sql.join(parts, sql` or `)})`;
  },
  cycle: (value) => idsOrNone(sql`${issue.cycleId}`, value),
  project: (value) => idsOrNone(sql`${issue.projectId}`, value),
  milestone: (value) => idsOrNone(sql`${issue.projectMilestoneId}`, value),
  text: (value) => {
    const text = value.trim().toLowerCase();
    // `strpos`, not LIKE: the text may hold `%` and `_`, which mean themselves here.
    return sql`(strpos(lower(${issue.title}), ${text}) > 0 or strpos(lower(${team.key} || '-' || ${issue.number}::text), ${text}) > 0)`;
  },
};

/** The clause of every key that is set and not empty (an empty list or a blank text is no filter, as in the matcher). */
function filterClauses(filter: ViewFilter, ctx: ScanContext): SQL[] {
  const clauses: SQL[] = [];
  for (const key of Object.keys(FILTER_SQL) as (keyof ViewFilter)[]) {
    const value = filter[key];
    if (value === undefined) continue;
    if (Array.isArray(value) ? value.length === 0 : value.trim() === '') continue;
    const clause = (FILTER_SQL[key] as (v: unknown, c: ScanContext) => SQL)(value, ctx);
    clauses.push(clause);
  }
  return clauses;
}

// A cursor holds the update time of the last row of a page, with microseconds (a JavaScript Date keeps milliseconds
// only), and its id.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function readCursor(cursor: string): { stamp: string; id: string } | null {
  const decoded = decodeCursor(cursor);
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
  const { u, i, ...rest } = decoded as { u?: unknown; i?: unknown };
  if (Object.keys(rest).length > 0) return null;
  if (typeof u !== 'string' || !STAMP.test(u) || Number.isNaN(Date.parse(u))) return null;
  if (typeof i !== 'string' || !isUuid(i)) return null;
  return { stamp: u, id: i.toLowerCase() };
}

const isRealDay = (text: string): boolean =>
  DAY.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && addDays(text, 0) === text;

const invalid = (message: string) => refuse('invalid_input', 400, { message });

export async function scanIssues(
  orm: Orm,
  requested: ClientActor,
  input: ScanInput,
): Promise<ScanResult> {
  const filter = viewFilterSchema.safeParse(input.filter);
  if (!filter.success) return invalid('The filter is not valid.');
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_SCAN_LIMIT) {
    return invalid(`limit must be an integer from 1 to ${MAX_SCAN_LIMIT}.`);
  }
  if (!isRealDay(input.today)) return invalid('today must be a day as YYYY-MM-DD.');
  const q = input.q?.trim();
  if (q !== undefined && q.length > MAX_QUERY_LENGTH) return invalid('The text is too long.');
  const cursor = input.cursor === undefined ? null : readCursor(input.cursor);
  if (input.cursor !== undefined && !cursor) return invalid('The cursor is not valid.');
  if (input.teamId !== undefined && !isUuid(input.teamId)) return refuse('not_found', 404);

  try {
    return await orm.transaction(
      async (tx) => {
        // First, so the permission reads are bounded too, and one slow scan cannot hold a connection.
        await tx.execute(
          sql`select set_config('statement_timeout', ${String(SEARCH_STATEMENT_TIMEOUT_MS)}, true)`,
        );
        const actor = await currentActor(tx, requested);
        if (!actor) return refuse('unauthenticated', 401);

        const teams = await tx
          .select({
            id: team.id,
            workspaceId: team.workspaceId,
            private: team.private,
            key: team.key,
          })
          .from(team)
          .where(eq(team.workspaceId, actor.workspaceId));
        const visible = teams.filter((access) => canSeeTeam(actor, access));
        let scope = visible;
        if (input.teamId !== undefined) {
          scope = visible.filter((access) => access.id === input.teamId);
          if (scope.length === 0) return refuse('not_found', 404);
        }
        if (scope.length === 0)
          return { ok: true as const, value: { items: [], nextCursor: null } };

        const ctx: ScanContext = {
          meId: actor.memberId,
          today: input.today,
          workspaceId: actor.workspaceId,
        };
        const conditions: (SQL | undefined)[] = [
          eq(issue.workspaceId, actor.workspaceId),
          inArray(
            issue.teamId,
            scope.map((access) => access.id),
          ),
          input.includeArchived ? undefined : isNull(issue.archivedAt),
          ...filterClauses(filter.data, ctx),
        ];
        if (q) {
          const terms = searchTerms(q);
          const matches = exactMatch(terms, {
            workspaceId: actor.workspaceId,
            teamIds: scope.map((access) => access.id),
            includeArchived: input.includeArchived === true,
            limit: input.limit,
            identifierTeamId: terms.identifier
              ? (scope.find((access) => access.key === terms.identifier?.key)?.id ?? null)
              : null,
            numberTeamId: input.teamId ?? null,
          });
          // Text with nothing to look for (one letter, only punctuation) matches nothing, as in the search.
          if (!matches) return { ok: true as const, value: { items: [], nextCursor: null } };
          conditions.push(matches);
        }
        if (cursor) {
          conditions.push(
            sql`(${issue.updatedAt}, ${issue.id}) < (${cursor.stamp}::timestamptz, ${cursor.id}::uuid)`,
          );
        }

        const rows = await tx
          .select({
            row: issue,
            stamp: sql<string>`to_char(${issue.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          })
          .from(issue)
          .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
          .where(and(...conditions))
          .orderBy(sql`${issue.updatedAt} desc`, sql`${issue.id} desc`)
          .limit(input.limit + 1);
        const shown = rows.slice(0, input.limit);
        const last = shown[shown.length - 1];
        return {
          ok: true as const,
          value: {
            items: shown.map((entry) => entry.row),
            nextCursor:
              rows.length > input.limit && last
                ? encodeCursor({ u: last.stamp, i: last.row.id })
                : null,
          },
        };
      },
      { accessMode: 'read only' },
    );
  } catch (error) {
    // The message of a database error holds the statement and its parameters: never forward or log it.
    if (databaseErrorInfo(error).code === '57014') return refuse('search_timeout', 503);
    throw error;
  }
}
