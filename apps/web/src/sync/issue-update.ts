// From the columns TanStack DB says changed to the update body of PATCH /api/w/:workspaceId/issues/:issueId.
// No browser or TanStack imports, so it is unit-testable.
import { type IssueUpdateInput, issueUpdateInput } from '@torch/shared/mutations/issue';
import { ApiError } from '../api.ts';

/** Only the columns the mutation lets a client change are mapped; everything else in `changes` is dropped. */
export function toIssueUpdate(changes: Record<string, unknown>): IssueUpdateInput {
  const body: Record<string, unknown> = {};
  if ('title' in changes) body.title = changes.title;
  if ('priority' in changes) body.priority = changes.priority;
  if ('state_id' in changes) body.stateId = changes.state_id;
  if ('assignee_id' in changes) body.assigneeId = changes.assignee_id;
  if ('estimate' in changes) body.estimate = changes.estimate;
  if ('due_date' in changes) body.dueDate = changes.due_date;
  if ('parent_id' in changes) body.parentId = changes.parent_id;
  if ('cycle_id' in changes) body.cycleId = changes.cycle_id;
  if ('project_id' in changes) body.projectId = changes.project_id;
  if ('project_milestone_id' in changes) body.projectMilestoneId = changes.project_milestone_id;
  if ('sort_order' in changes) body.sortOrder = changes.sort_order;

  const parsed = issueUpdateInput.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(
      400,
      'invalid_input',
      parsed.error.issues[0]?.message ?? 'The change is not valid.',
    );
  }
  return parsed.data;
}
