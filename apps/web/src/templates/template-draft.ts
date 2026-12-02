// From a template to the draft of the create dialog and back. A template holds ids and plain values; whatever it points at
// may have changed since it was saved (a state archived, a label gone, a person deactivated), so each id is looked up
// again in what the team has now, and what is no longer there is left out and reported. Text the person already typed is
// theirs: a template fills an empty title and an empty description, never replaces them.
import type { TemplateFields } from '@torch/shared/templates';
import { MAX_DUE_IN_DAYS } from '@torch/shared/templates';
import type { Draft } from '../issues/CreateIssueDialog.tsx';
import { addDays } from '../issues/model/day.ts';
import type { SyncedLabel, SyncedMember, SyncedWorkflowState } from '../sync/collections.ts';

export type DroppedField = 'state' | 'labels' | 'assignee';

export type TemplateContext = {
  /** The states of the team (archived ones may be in the list; they are not used). */
  states: readonly SyncedWorkflowState[];
  /** The labels a picker offers: not archived. */
  labels: readonly SyncedLabel[];
  /** The members a picker offers; a deactivated one in the list is not used. */
  members: readonly SyncedMember[];
  /** The person's today, `YYYY-MM-DD`: the due date counts from it. */
  today: string;
  /** What the person already typed in the dialog. */
  typed?: { title: string; description: string };
};

/** The draft a template gives, and which of its references could not be used. */
export function templateToDraft(
  fields: TemplateFields,
  context: TemplateContext,
): { draft: Partial<Draft>; dropped: DroppedField[] } {
  const draft: Partial<Draft> = {};
  const dropped: DroppedField[] = [];
  const typed = context.typed ?? { title: '', description: '' };

  if (fields.title !== undefined && typed.title.trim() === '') draft.title = fields.title;
  if (fields.description !== undefined && typed.description.trim() === '') {
    draft.description = fields.description;
  }
  if (fields.priority !== undefined) draft.priority = fields.priority;
  if (fields.estimate !== undefined) draft.estimate = fields.estimate;
  if (fields.dueInDays !== undefined) draft.dueDate = addDays(context.today, fields.dueInDays);

  if (fields.stateId !== undefined) {
    const usable = context.states.some(
      (state) => state.id === fields.stateId && !state.archived_at,
    );
    if (usable) draft.stateId = fields.stateId;
    else dropped.push('state');
  }
  if (fields.assigneeId !== undefined) {
    if (fields.assigneeId === null) draft.assigneeId = null;
    else if (
      context.members.some((member) => member.id === fields.assigneeId && !member.deactivated_at)
    ) {
      draft.assigneeId = fields.assigneeId;
    } else dropped.push('assignee');
  }
  if (fields.labelIds !== undefined && fields.labelIds.length > 0) {
    const usable = fields.labelIds.filter((id) =>
      context.labels.some((label) => label.id === id && !label.archived_at),
    );
    if (usable.length > 0) draft.labelIds = usable;
    if (usable.length < fields.labelIds.length) dropped.push('labels');
  }
  return { draft, dropped };
}

/** The days from `today` to `due` when the date is today or up to a year ahead; nothing for any other date. */
export function dueInDaysOf(today: string, due: string | null | undefined): number | undefined {
  if (!due) return undefined;
  const days = Math.round(
    (Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  );
  return days >= 0 && days <= MAX_DUE_IN_DAYS ? days : undefined;
}

/** What a draft saves as a template: only what the person set, the due date as days after the issue is created. */
export function fieldsOfDraft(draft: Draft, today: string): TemplateFields {
  const fields: TemplateFields = {};
  if (draft.title.trim()) fields.title = draft.title.trim();
  if (draft.description?.trim()) fields.description = draft.description;
  if (draft.stateId !== undefined) fields.stateId = draft.stateId;
  if (draft.priority !== undefined) fields.priority = draft.priority;
  if (draft.estimate !== undefined) fields.estimate = draft.estimate;
  if (draft.assigneeId !== undefined) fields.assigneeId = draft.assigneeId;
  if (draft.labelIds?.length) fields.labelIds = draft.labelIds;
  const days = dueInDaysOf(today, draft.dueDate);
  if (days !== undefined) fields.dueInDays = days;
  return fields;
}
