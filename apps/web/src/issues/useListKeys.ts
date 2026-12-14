// The keyboard of an issue list: one registration per key, through the shortcut registry, so `?` lists them and a plain
// key never fires while a text field has focus.
import { useShortcut } from '../keys/useShortcut.ts';

export type PickerKind =
  | 'state'
  | 'priority'
  | 'assignee'
  | 'labels'
  | 'due'
  | 'estimate'
  | 'cycle'
  | 'project'
  | 'milestone';

export type ListActions = {
  next: () => void;
  prev: () => void;
  select: () => void;
  clear: () => void;
  rename: () => void;
  picker: (kind: PickerKind) => void;
  /** Space: preview the current issue in the side panel. */
  peek?: () => void;
};

/** `enabled` is false while something else owns the keys (a picker or a dialog is open). */
export function useListKeys(actions: ListActions, enabled = true): void {
  const on = { enabled };
  useShortcut(
    { id: 'issues.next', keys: 'j', labelKey: 'shortcuts.issues.next', scope: 'issues' },
    actions.next,
    on,
  );
  useShortcut(
    { id: 'issues.prev', keys: 'k', labelKey: 'shortcuts.issues.prev', scope: 'issues' },
    actions.prev,
    on,
  );
  useShortcut(
    { id: 'issues.select', keys: 'x', labelKey: 'shortcuts.issues.select', scope: 'issues' },
    actions.select,
    on,
  );
  useShortcut(
    { id: 'issues.clear', keys: 'escape', labelKey: 'shortcuts.issues.clear', scope: 'issues' },
    actions.clear,
    on,
  );
  useShortcut(
    { id: 'issues.rename', keys: 'f2', labelKey: 'shortcuts.issues.rename', scope: 'issues' },
    actions.rename,
    on,
  );
  useShortcut(
    { id: 'issues.peek', keys: 'space', labelKey: 'shortcuts.issues.peek', scope: 'issues' },
    () => actions.peek?.(),
    on,
  );
  useShortcut(
    { id: 'issues.state', keys: 's', labelKey: 'shortcuts.issues.state', scope: 'issues' },
    () => actions.picker('state'),
    on,
  );
  useShortcut(
    { id: 'issues.priority', keys: 'p', labelKey: 'shortcuts.issues.priority', scope: 'issues' },
    () => actions.picker('priority'),
    on,
  );
  useShortcut(
    { id: 'issues.assignee', keys: 'a', labelKey: 'shortcuts.issues.assignee', scope: 'issues' },
    () => actions.picker('assignee'),
    on,
  );
  useShortcut(
    { id: 'issues.labels', keys: 'l', labelKey: 'shortcuts.issues.labels', scope: 'issues' },
    () => actions.picker('labels'),
    on,
  );
  useShortcut(
    { id: 'issues.due', keys: 'd', labelKey: 'shortcuts.issues.due', scope: 'issues' },
    () => actions.picker('due'),
    on,
  );
}
