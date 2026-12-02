// The command palette is opened from several places that do not share a React parent (the `Cmd+K` shortcut, the header
// button, the "Search" command of a menu), so they all go through this one store and the host in the shell draws it.

let open = false;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of [...listeners]) listener();
};

export const paletteStore = {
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
  toggle() {
    open = !open;
    notify();
  },
  get: (): boolean => open,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
