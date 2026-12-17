// The handoffs sent in the last minute: each is held by the server for 60 seconds so the sender can take it back. This
// small store outlives the composer (the person goes on working), keeps what they had written so Undo can put it back,
// and tells the toast what to count down. The window is the server's own (`releaseAt - createdAt`) measured from when the
// answer arrived here, so a wrong clock on this machine cannot change it.
import type { Draft } from './draft.ts';

export type PendingSend = {
  workspaceId: string;
  handoffId: string;
  /** How many people it went to. */
  count: number;
  windowMs: number;
  /** `Date.now()` at which the window ends. */
  deadline: number;
  draft: Draft;
};

let items: PendingSend[] = [];
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};

export const pendingSends = (): readonly PendingSend[] => items;

export function addPending(input: Omit<PendingSend, 'deadline'>, now = Date.now()): void {
  items = [
    ...items.filter((item) => item.handoffId !== input.handoffId),
    { ...input, deadline: now + input.windowMs },
  ];
  emit();
}

export function removePending(handoffId: string): void {
  const next = items.filter((item) => item.handoffId !== handoffId);
  if (next.length === items.length) return;
  items = next;
  emit();
}

export function clearPending(): void {
  items = [];
  emit();
}

export function subscribePending(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
