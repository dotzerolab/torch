// How a field changed on both sides is shown in the report: the name of the field and its two values in the words the rest of
// the app uses (the pickers, the history). A field or a value this file has no words for is shown as it is: text, never more.

const FIELD_KEYS: Record<string, string> = {
  title: 'import.conflicts.field.title',
  description: 'import.conflicts.field.description',
  parentId: 'import.conflicts.field.parent',
  stateId: 'picker.state',
  priority: 'picker.priority',
  assigneeId: 'picker.assignee',
  dueDate: 'picker.dueDate',
  estimate: 'picker.estimate',
};

/** The i18n key for the name of a field, or null for one with no words here. */
export function conflictFieldKey(field: unknown): string | null {
  return typeof field === 'string' && Object.hasOwn(FIELD_KEYS, field)
    ? (FIELD_KEYS[field] ?? null)
    : null;
}

export type ConflictWords = {
  /** What a value that is not set looks like. */
  none: string;
  priority: (value: number) => string;
  member: (id: string) => string | undefined;
  date: (iso: string) => string;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function conflictValue(field: unknown, raw: unknown, words: ConflictWords): string {
  if (raw === null || raw === undefined || raw === '') return words.none;
  if (field === 'priority') {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
    if (Number.isInteger(n)) return words.priority(n);
  }
  if (field === 'assigneeId' && typeof raw === 'string') return words.member(raw) ?? raw;
  if (field === 'dueDate' && typeof raw === 'string' && DAY.test(raw)) return words.date(raw);
  return typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? String(raw));
}
