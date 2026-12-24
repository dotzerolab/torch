// The matcher of a view filter, shared by the web (rows in the browser) and the server (the MCP tools, which scan in SQL
// and are checked against this). One definition of what each key of a filter means. Pure: no clock (the caller says what
// day it is), no store, no React, no Node imports (this file reaches the browser bundle).
import type { ViewFilter } from './views.ts';

/** The fields of an issue a filter reads. Plain types: the web's synced row and a server row both fit. */
export type MatchRow = {
  /** `ENG-12`; empty for an issue the server has not numbered yet. */
  identifier: string;
  labelIds: readonly string[];
  issue: {
    title: string;
    state_id: string;
    priority: number;
    assignee_id: string | null;
    creator_id: string;
    /** `YYYY-MM-DD` */
    due_date: string | null;
    cycle_id: string | null;
    project_id: string | null;
    project_milestone_id: string | null;
  };
};

export type MatchContext = {
  /** The member who looks at the view: what `me` means. */
  meId: string;
  /** Today as `YYYY-MM-DD`, in the person's day. */
  today: string;
  /** The type of a workflow state, or undefined for a state the person cannot read. */
  stateTypeOf(stateId: string): string | undefined;
};

/** `day` (`YYYY-MM-DD`) moved by `count` days (negative goes back). */
export function addDays(day: string, count: number): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date + count)).toISOString().slice(0, 10);
}

const DONE_TYPES = new Set(['completed', 'canceled']);

/** A cycle, project or milestone filter: ids, and `none` for an issue that has none; null when the filter is not set. */
function planningTest(
  values: readonly string[] | undefined,
): ((id: string | null) => boolean) | null {
  if (!values?.length) return null;
  const ids = new Set(values);
  return (id) => (id === null ? ids.has('none') : ids.has(id));
}

/** The test of a filter, made once for a whole list. */
export function compileFilter(filter: ViewFilter, ctx: MatchContext): (row: MatchRow) => boolean {
  const set = <T>(items: readonly T[] | undefined) => (items?.length ? new Set(items) : null);
  const states = set(filter.state);
  const types = set<string>(filter.stateType);
  const assignees = set(filter.assignee?.map((id) => (id === 'me' ? ctx.meId : id)));
  const creators = set(filter.creator?.map((id) => (id === 'me' ? ctx.meId : id)));
  const priorities = set(filter.priority);
  const labels = set(filter.label);
  const due = set(filter.due);
  const cycles = planningTest(filter.cycle);
  const projects = planningTest(filter.project);
  const milestones = planningTest(filter.milestone);
  const text = filter.text?.trim().toLowerCase() || null;
  // "This week" is the seven days from today, today included.
  const weekEnd = addDays(ctx.today, 6);
  // `none` is its own word in the filter, but an assignee id cannot be it: a row with no assignee is looked up as `none`.
  const wantsUnassigned = filter.assignee?.includes('none') ?? false;

  return (row) => {
    const { issue } = row;
    if (states && !states.has(issue.state_id)) return false;
    if (types) {
      const type = ctx.stateTypeOf(issue.state_id);
      if (!type || !types.has(type)) return false;
    }
    if (assignees || wantsUnassigned) {
      const assignee = issue.assignee_id;
      const hit = assignee === null ? wantsUnassigned : assignees?.has(assignee) === true;
      if (!hit) return false;
    }
    if (creators && !creators.has(issue.creator_id)) return false;
    if (cycles && !cycles(issue.cycle_id)) return false;
    if (projects && !projects(issue.project_id)) return false;
    if (milestones && !milestones(issue.project_milestone_id)) return false;
    if (priorities && !priorities.has(issue.priority)) return false;
    if (labels && !row.labelIds.some((id) => labels.has(id))) return false;
    if (due) {
      const day = issue.due_date;
      const open = !DONE_TYPES.has(ctx.stateTypeOf(issue.state_id) ?? '');
      const hit =
        (due.has('none') && day === null) ||
        (day !== null && due.has('overdue') && open && day < ctx.today) ||
        (day !== null && due.has('week') && day >= ctx.today && day <= weekEnd);
      if (!hit) return false;
    }
    if (
      text &&
      !issue.title.toLowerCase().includes(text) &&
      !row.identifier.toLowerCase().includes(text)
    ) {
      return false;
    }
    return true;
  };
}

export function matchesFilter(row: MatchRow, filter: ViewFilter, ctx: MatchContext): boolean {
  return compileFilter(filter, ctx)(row);
}
