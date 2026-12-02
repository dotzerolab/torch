// The full-text vector of an issue, as one SQL fragment. Every search statement builds its predicate from this fragment,
// so the query calls `issue_search_vector` with the exact arguments of the index (migration 0008) and the planner uses it.
// Nothing is stored on the issue row: the index is an expression index, kept in step by the database on every write.
import { issue } from '@torch/shared/db/schema';
import { type SQL, sql } from 'drizzle-orm';

/** `issue_search_vector(issue.title, issue.description)`: the expression `issue_search_vector_idx` indexes. */
export const issueSearchVector: SQL = sql`issue_search_vector(${issue.title}, ${issue.description})`;
