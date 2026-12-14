// The keys of the Inbox, all in the `inbox` scope so the `?` help lists them as one group: j and k move, Enter opens, e
// archives (or opens a handoff), u marks a notification read, Shift+A marks all read. Typing in a field never fires one.
import { useShortcut } from '../keys/useShortcut.ts';

export type InboxKeyActions = {
  next: () => void;
  prev: () => void;
  open: () => void;
  archive: () => void;
  read: () => void;
  readAll: () => void;
};

export function useInboxKeys(actions: InboxKeyActions, enabled: boolean): void {
  const scope = 'inbox';
  useShortcut(
    { id: 'inbox.next', keys: 'j', labelKey: 'shortcuts.inbox.next', scope },
    actions.next,
    { enabled },
  );
  useShortcut(
    { id: 'inbox.prev', keys: 'k', labelKey: 'shortcuts.inbox.prev', scope },
    actions.prev,
    { enabled },
  );
  useShortcut(
    { id: 'inbox.open', keys: 'enter', labelKey: 'shortcuts.inbox.open', scope },
    () => {
      // The registry takes the key before the page does, so a focused button or link would never get its Enter: it is
      // given back here. Anything else opens the selected row.
      const active = document.activeElement;
      const control = active?.closest('button, a[href], summary');
      if (control instanceof HTMLElement) control.click();
      else actions.open();
    },
    { enabled },
  );
  useShortcut(
    { id: 'inbox.archive', keys: 'e', labelKey: 'shortcuts.inbox.archive', scope },
    actions.archive,
    { enabled },
  );
  useShortcut(
    { id: 'inbox.read', keys: 'u', labelKey: 'shortcuts.inbox.read', scope },
    actions.read,
    { enabled },
  );
  useShortcut(
    { id: 'inbox.readAll', keys: 'shift+a', labelKey: 'shortcuts.inbox.readAll', scope },
    actions.readAll,
    { enabled },
  );
}
