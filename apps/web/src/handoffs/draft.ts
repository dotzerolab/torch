// The composer's draft, kept per workspace in the browser so a reload (or a slip of the finger) loses nothing. It is
// wiped when the handoff is sent and put back by Undo. Storage may be missing or full (a private window): every access
// is guarded and the composer works without it.
export type Draft = {
  title: string;
  body: string;
  message: string;
  project: string;
  recipientIds: string[];
  /** What the draft was started from (`issue:ENG-12`, `reply:<id>`, or empty): another start is another draft. */
  context?: string;
};

const keyOf = (workspaceId: string) => `handoff-draft.${workspaceId}`;

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

export function loadDraft(workspaceId: string): Draft | null {
  try {
    const raw = localStorage.getItem(keyOf(workspaceId));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const { title, body, message, project, recipientIds, context } = value as Record<
      string,
      unknown
    >;
    if (
      typeof title !== 'string' ||
      typeof body !== 'string' ||
      typeof message !== 'string' ||
      typeof project !== 'string' ||
      !isStrings(recipientIds)
    ) {
      return null;
    }
    return {
      title,
      body,
      message,
      project,
      recipientIds,
      ...(typeof context === 'string' && context !== '' ? { context } : {}),
    };
  } catch {
    return null;
  }
}

export function saveDraft(workspaceId: string, draft: Draft): void {
  try {
    localStorage.setItem(keyOf(workspaceId), JSON.stringify(draft));
  } catch {
    // Not kept; the composer still works.
  }
}

export function clearDraft(workspaceId: string): void {
  try {
    localStorage.removeItem(keyOf(workspaceId));
  } catch {
    // Nothing to clear.
  }
}

/** A draft with nothing in it is not worth keeping. */
export const isEmptyDraft = (draft: Draft): boolean =>
  draft.title.trim() === '' &&
  draft.body.trim() === '' &&
  draft.message.trim() === '' &&
  draft.project.trim() === '' &&
  draft.recipientIds.length === 0;
