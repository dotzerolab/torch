// The "new issue" dialog is opened from several places that do not share a React parent: the header button, the `c` key, a
// "+" in a section, a sub-issue button, and the toast of a refused create. They all go through this one store, and the
// host in the shell draws the dialog.
import type { IssueCreateInput } from '@torch/shared/mutations/issue';

/** What the dialog starts with; every field is optional, the title is empty unless the draft of a refused create is given. */
export type CreateDefaults = Partial<Omit<IssueCreateInput, 'teamId' | 'externalRef'>> & {
  /** The team to create in; the team on screen when absent. */
  teamId?: string;
};

export type CreateRequest = {
  defaults: CreateDefaults;
  /** For "Sub-issue of ENG-12": the identifier of the parent named by `defaults.parentId`. */
  parentIdentifier?: string;
  /** Changes with every request, so asking again for the dialog that is open starts it afresh. */
  seq: number;
};

let current: CreateRequest | null = null;
let counter = 0;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of [...listeners]) listener();
};

export const createDialog = {
  open(defaults: CreateDefaults = {}, parentIdentifier?: string) {
    counter += 1;
    current = { defaults, ...(parentIdentifier ? { parentIdentifier } : {}), seq: counter };
    notify();
  },
  close() {
    if (current === null) return;
    current = null;
    notify();
  },
  get: (): CreateRequest | null => current,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
