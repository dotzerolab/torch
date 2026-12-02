import { useEffect, useSyncExternalStore } from 'react';
import { Dialog } from '../design/components/Dialog.tsx';
import { Kbd } from '../design/components/Kbd.tsx';
import { useT } from '../design/locale.tsx';
import { helpStore } from './help-store.ts';
import { listShortcuts } from './keymap.ts';
import { useShortcut } from './useShortcut.ts';

/** The keyboard cheat sheet: `?` opens it, and it lists whatever is registered at that moment. */
export function ShortcutHelp() {
  const t = useT();
  const open = useSyncExternalStore(helpStore.subscribe, helpStore.get, () => false);
  // The help goes with the frame that shows it: another workspace starts with it shut.
  useEffect(() => helpStore.close, []);
  useShortcut({ id: 'shortcuts.help', keys: '?', labelKey: 'shortcuts.help' }, helpStore.open);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? helpStore.open() : helpStore.close())}
      title={t('shortcuts.title')}
    >
      {open ? (
        <ul className="shortcut-list">
          {listShortcuts().map((shortcut) => (
            <li key={shortcut.id} className="shortcut-list__item">
              <span>{t(shortcut.labelKey)}</span>
              <Kbd keys={shortcut.keys} />
            </li>
          ))}
        </ul>
      ) : null}
    </Dialog>
  );
}
