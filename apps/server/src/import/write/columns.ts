// From the fields the mapping names to the columns of the rows. One function for a whole row (a create) and for any few
// fields of it (an update): the same names, the same translation, so a value is never written two different ways.
// Moments come as ISO text on both sides of the comparison and become dates only here; a value that moves as one (the
// place of an issue, its state with the three dates, its project with the milestone) is spelled out in its columns.
import type { ImportKind } from '@torch/shared/import-access';

export type Fields = Record<string, unknown>;

const moment = (value: unknown): Date | null =>
  typeof value === 'string' ? new Date(value) : null;
/** A moment that must not be null: the row has a default and the mapping always gives one. */
const required = (value: unknown): Date => moment(value) ?? new Date(0);

type Spec = {
  /** Fields that are columns of the same name and need no change. */
  plain: readonly string[];
  /** Fields that are moments, and may be empty. */
  times?: readonly string[];
  /** Moments that are never empty. */
  requiredTimes?: readonly string[];
  /** Fields written by other code than the row's own insert or update (their rows, or a later step). */
  elsewhere?: readonly string[];
};

const SPECS: Partial<Record<ImportKind, Spec>> = {
  team: {
    plain: [
      'key',
      'name',
      'private',
      'timezone',
      'cyclesEnabled',
      'cycleWeeks',
      'cycleStartWeekday',
      'cycleStartMinute',
      'cycleUpcoming',
      'triageEnabled',
      'estimateScale',
      'movingFrom',
    ],
  },
  state: { plain: ['teamId', 'name', 'type', 'position', 'color'], times: ['archivedAt'] },
  label: {
    plain: ['teamId', 'parentId', 'name', 'color', 'isGroup'],
    times: ['archivedAt'],
  },
  cycle: {
    plain: ['teamId', 'number', 'name', 'timezone'],
    requiredTimes: ['startsAt', 'endsAt'],
    times: ['startedAt', 'completedAt'],
    elsewhere: ['days'],
  },
  project: {
    plain: [
      'name',
      'icon',
      'summary',
      'content',
      'leadId',
      'status',
      'startDate',
      'targetDate',
      'health',
      'createdBy',
    ],
    times: ['healthAt', 'archivedAt'],
    requiredTimes: ['createdAt', 'updatedAt'],
  },
  milestone: {
    plain: ['projectId', 'name', 'description', 'targetDate', 'sortOrder'],
    requiredTimes: ['createdAt', 'updatedAt'],
  },
  project_update: {
    plain: ['projectId', 'authorId', 'health', 'body'],
    requiredTimes: ['createdAt'],
    times: ['editedAt', 'deletedAt'],
  },
  initiative: {
    plain: ['name', 'description', 'ownerId', 'targetDate'],
    requiredTimes: ['createdAt', 'updatedAt'],
    times: ['archivedAt'],
  },
  document: {
    plain: ['teamId', 'title', 'body', 'createdBy', 'updatedBy', 'projectId'],
    requiredTimes: ['createdAt', 'updatedAt'],
    times: ['archivedAt'],
  },
  issue: {
    plain: [
      'title',
      'description',
      'priority',
      'estimate',
      'dueDate',
      'assigneeId',
      'creatorId',
      'sortOrder',
      'cycleId',
    ],
    requiredTimes: ['createdAt', 'updatedAt'],
    times: ['archivedAt'],
    // `place`, `state` and `project` are compound; `parentId` is written by its own pass.
    elsewhere: ['parentId'],
  },
  relation: {
    plain: ['teamId', 'issueId', 'relatedTeamId', 'relatedIssueId', 'type', 'createdBy'],
    requiredTimes: ['createdAt'],
  },
  comment: {
    plain: ['teamId', 'issueId', 'parentId', 'authorId', 'body', 'reactions', 'resolvedBy'],
    requiredTimes: ['createdAt'],
    times: ['editedAt', 'resolvedAt', 'deletedAt'],
  },
  link: {
    plain: ['teamId', 'issueId', 'url', 'title', 'createdBy'],
    requiredTimes: ['createdAt'],
  },
  view: {
    plain: ['teamId', 'ownerId', 'name', 'filters', 'display', 'shared'],
    requiredTimes: ['createdAt', 'updatedAt'],
  },
  template: { plain: ['teamId', 'name', 'fields'] },
};

/** The columns for these fields of one kind. A field no column holds is left out; an unknown field is a mistake. */
export function toColumns(kind: ImportKind, fields: Fields): Record<string, unknown> {
  const spec = SPECS[kind];
  if (!spec) throw new Error(`no columns for ${kind}`);
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (spec.plain.includes(name)) out[name] = value;
    else if (spec.times?.includes(name)) out[name] = moment(value);
    else if (spec.requiredTimes?.includes(name)) out[name] = required(value);
    else if (spec.elsewhere?.includes(name)) continue;
    else if (kind === 'issue' && name === 'place') {
      const place = value as { teamId: string; number: number };
      out.teamId = place.teamId;
      out.number = place.number;
    } else if (kind === 'issue' && name === 'state') {
      const state = value as {
        stateId: string;
        startedAt: string | null;
        completedAt: string | null;
        canceledAt: string | null;
      };
      out.stateId = state.stateId;
      out.startedAt = moment(state.startedAt);
      out.completedAt = moment(state.completedAt);
      out.canceledAt = moment(state.canceledAt);
    } else if (kind === 'issue' && name === 'project') {
      const project = value as { projectId: string | null; milestoneId: string | null };
      out.projectId = project.projectId;
      out.projectMilestoneId = project.milestoneId;
    } else {
      throw new Error(`${kind}: no column for the field ${name}`);
    }
  }
  return out;
}

/** The names of the fields of a kind that are written some other way (a second pass, or their own rows). */
export const writtenElsewhere = (kind: ImportKind): readonly string[] =>
  SPECS[kind]?.elsewhere ?? [];

export { moment };
