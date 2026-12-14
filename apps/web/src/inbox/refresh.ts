// Tells every reader of the Inbox (the screen, the sidebar badge) that something changed, so they read again at once
// instead of at the next tick. A handoff action or a triage key calls `refreshInbox` after the server answered.
const listeners = new Set<() => void>();

export function refreshInbox(): void {
  for (const listener of listeners) listener();
}

/** Registers a reader; the returned function removes it. */
export function onInboxChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
