// The shortcut help is opened by the `?` key and by the "Show keyboard shortcuts" command of the palette. Both go through
// this one store, and the dialog in the shell draws it.

let open = false;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of [...listeners]) listener();
};

export const helpStore = {
  open() {
    if (open) return;
    open = true;
    notify();
  },
  close() {
    if (!open) return;
    open = false;
    notify();
  },
  get: (): boolean => open,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
