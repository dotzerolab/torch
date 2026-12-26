// What the sections of an opened issue make of their rows: its relations seen from its own end, how far its sub-issues
// are, and what one line of its history says. Pure, so the sentences are tested in both languages without a screen.
import type {
  SyncedActivity,
  SyncedIssueRelation,
  SyncedWorkflowState,
} from '../../sync/collections.ts';
import type { IssueRow } from './engine.ts';

export type RelationKind = 'blocks' | 'blocked_by' | 'related' | 'duplicate' | 'duplicated_by';
export type RelationView = { id: string; kind: RelationKind; otherId: string };

/** The relations of an issue, each read from the issue's own end: `A blocks B` is "blocks B" on A and "blocked by A" on B. */
export function relationsOf(rows: readonly SyncedIssueRelation[], issueId: string): RelationView[] {
  const views: RelationView[] = [];
  for (const row of rows) {
    const mine = row.issue_id === issueId;
    if (!mine && row.related_issue_id !== issueId) continue;
    const otherId = mine ? row.related_issue_id : row.issue_id;
    const kind: RelationKind | null =
      row.type === 'blocks'
        ? mine
          ? 'blocks'
          : 'blocked_by'
        : row.type === 'duplicate'
          ? mine
            ? 'duplicate'
            : 'duplicated_by'
          : row.type === 'related'
            ? 'related'
            : null;
    if (kind) views.push({ id: row.id, kind, otherId });
  }
  return views;
}

/**
 * The issues a person can relate to one when they type `query`, at most `limit`: the one whose identifier is exactly what
 * was typed comes first, then the ones whose identifier starts with it, then the rest (title or any part of an identifier),
 * each group in the order of `rows`. Without the ranking "ENG-3" could fill the list with ENG-30 to ENG-37 and leave
 * ENG-3 out whenever it sits late in `rows`.
 */
export function relationCandidates(
  rows: readonly IssueRow[],
  query: string,
  options: { selfId: string; taken: ReadonlySet<string>; limit: number },
): IssueRow[] {
  const text = query.trim().toLowerCase();
  if (!text) return [];
  const exact: IssueRow[] = [];
  const prefix: IssueRow[] = [];
  const other: IssueRow[] = [];
  for (const row of rows) {
    if (row.id === options.selfId || options.taken.has(row.id)) continue;
    const identifier = row.identifier.toLowerCase();
    if (identifier === text) exact.push(row);
    else if (identifier.startsWith(text)) prefix.push(row);
    else if (identifier.includes(text) || row.issue.title.toLowerCase().includes(text)) {
      other.push(row);
    }
  }
  return [...exact, ...prefix, ...other].slice(0, options.limit);
}

/** The sub-issues of an issue among the rows of its team, and how many of them are completed. */
export function subIssueProgress(
  rows: readonly IssueRow[],
  parentId: string,
  states: ReadonlyMap<string, Pick<SyncedWorkflowState, 'type'>>,
): { children: IssueRow[]; done: number } {
  const children = rows.filter((row) => row.issue.parent_id === parentId);
  const done = children.filter(
    (row) => states.get(row.issue.state_id)?.type === 'completed',
  ).length;
  return { children, done };
}

const FIELD_KEYS: Record<string, string> = {
  title: 'title',
  description: 'description',
  stateId: 'state',
  priority: 'priority',
  estimate: 'estimate',
  assigneeId: 'assignee',
  dueDate: 'dueDate',
  parentId: 'parent',
};

export type ActivityLookup = {
  /** The name of the person who acted; an id the workspace does not list is `undefined`. */
  member: (id: string) => string | undefined;
  state: (id: string) => string | undefined;
  label: (id: string) => string | undefined;
  priority: (value: number) => string;
  /** A value that has no name (an empty one, "none"). */
  none: string;
  someone: string;
};

/** One line of history as an i18n key and its values; the key is always one the catalogs have. */
export function describeActivity(
  row: Pick<SyncedActivity, 'type' | 'actor_id' | 'field' | 'from_value' | 'to_value'>,
  lookup: ActivityLookup,
  fieldName: (key: string) => string,
): { key: string; vars: Record<string, string> } {
  const actor = (row.actor_id && lookup.member(row.actor_id)) || lookup.someone;
  const value = (field: string | null, raw: unknown): string => {
    if (raw === null || raw === undefined || raw === '') return lookup.none;
    const text = String(raw);
    switch (field) {
      case 'stateId':
        return lookup.state(text) ?? lookup.none;
      case 'assigneeId':
        return lookup.member(text) ?? lookup.someone;
      case 'priority':
        return Number(raw) === 0 ? lookup.none : lookup.priority(Number(raw));
      case 'parentId':
        return lookup.none;
      default:
        return text;
    }
  };
  switch (row.type) {
    case 'issue.created':
    case 'issue.archived':
    case 'issue.unarchived':
    case 'issue.relation_added':
    case 'issue.relation_removed':
    case 'issue.subscriber_added':
    case 'issue.subscriber_removed':
    case 'issue.link_added':
    case 'issue.link_removed':
      return { key: `issue.activity.${row.type.slice('issue.'.length)}`, vars: { actor } };
    case 'issue.label_added':
    case 'issue.label_removed': {
      const id = String(row.type === 'issue.label_added' ? row.to_value : row.from_value);
      return {
        key: `issue.activity.${row.type.slice('issue.'.length)}`,
        vars: { actor, label: lookup.label(id) ?? lookup.none },
      };
    }
    case 'issue.field_changed': {
      const known = row.field ? FIELD_KEYS[row.field] : undefined;
      if (!known) return { key: 'issue.activity.unknown', vars: { actor } };
      // The text of a description is never shown in the history.
      if (row.field === 'description')
        return { key: 'issue.activity.description', vars: { actor } };
      return {
        key: 'issue.activity.field_changed',
        vars: {
          actor,
          field: fieldName(known),
          from: value(row.field, row.from_value),
          to: value(row.field, row.to_value),
        },
      };
    }
    case 'issue.imported': {
      const identifier = isRecord(row.to_value) ? row.to_value.identifier : undefined;
      return {
        key: 'issue.activity.imported',
        // The writer is the import itself: these rows have no actor, so the sentences name none.
        vars: {
          identifier: typeof identifier === 'string' && identifier ? identifier : lookup.none,
        },
      };
    }
    case 'issue.import_updated': {
      // Only the fields this screen has a name for are told: the list is the writer's, the words are ours.
      const raw =
        isRecord(row.to_value) && Array.isArray(row.to_value.fields) ? row.to_value.fields : [];
      const names = raw.flatMap((field) =>
        typeof field === 'string' && FIELD_KEYS[field] ? [fieldName(FIELD_KEYS[field])] : [],
      );
      return names.length > 0
        ? { key: 'issue.activity.import_updated', vars: { fields: names.join(', ') } }
        : { key: 'issue.activity.import_updated_any', vars: {} };
    }
    default:
      return { key: 'issue.activity.unknown', vars: { actor } };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const MOST_STATES = 20;
const isoOrNull = (value: unknown): string | null =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;

/** What an imported issue remembers of the other tool, read from the history row: the words are text, never markup. */
export type ImportedDetails = {
  createdAt: string | null;
  author: string | null;
  previousIdentifiers: string[];
  states: { name: string; from: string | null; to: string | null }[];
};

/** The extra lines under "imported from Linear": null when the row holds none of them. Anything that is not text or a date is dropped. */
export function importedDetails(toValue: unknown): ImportedDetails | null {
  if (!isRecord(toValue)) return null;
  const details: ImportedDetails = {
    createdAt: isoOrNull(toValue.createdAt),
    author: typeof toValue.author === 'string' && toValue.author ? toValue.author : null,
    previousIdentifiers: Array.isArray(toValue.previousIdentifiers)
      ? toValue.previousIdentifiers.filter(
          (id): id is string => typeof id === 'string' && id !== '',
        )
      : [],
    states: Array.isArray(toValue.states)
      ? toValue.states
          .slice(-MOST_STATES)
          .flatMap((span) =>
            isRecord(span) && typeof span.name === 'string' && span.name
              ? [{ name: span.name, from: isoOrNull(span.from), to: isoOrNull(span.to) }]
              : [],
          )
      : [],
  };
  const empty =
    details.createdAt === null &&
    details.author === null &&
    details.previousIdentifiers.length === 0 &&
    details.states.length === 0;
  return empty ? null : details;
}

/** The types `describeActivity` has a sentence for (the catalogs are checked against them). */
export const ACTIVITY_KEYS = [
  'created',
  'archived',
  'unarchived',
  'relation_added',
  'relation_removed',
  'subscriber_added',
  'subscriber_removed',
  'link_added',
  'link_removed',
  'label_added',
  'label_removed',
  'field_changed',
  'description',
  'imported',
  'import_updated',
  'import_updated_any',
  'unknown',
] as const;
