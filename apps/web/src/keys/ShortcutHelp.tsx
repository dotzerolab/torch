import { useEffect, useState, useSyncExternalStore } from 'react';
import { Dialog } from '../design/components/Dialog.tsx';
import { Input } from '../design/components/Input.tsx';
import { Kbd } from '../design/components/Kbd.tsx';
import { useT } from '../design/locale.tsx';
import { containsWords } from '../palette/fold.ts';
import { helpStore } from './help-store.ts';
import { listShortcuts, type Shortcut } from './keymap.ts';
import { useShortcut } from './useShortcut.ts';

/** Scopes the help has a heading for; any other scope is named as it is written. */
const KNOWN_SCOPES = new Set(['global', 'issues', 'filter', 'peek', 'inbox', 'roadmap']);

/** What the filter reads of a shortcut: its label, and its keys as a person says them (`mod` is Cmd or Ctrl). */
const searchable = (label: string, keys: string) =>
  `${label} ${keys.replace(/\bmod\b/g, 'mod cmd ctrl').replace(/\balt\b/g, 'alt option')}`;

function ShortcutList() {
  const t = useT();
  const [filter, setFilter] = useState('');
  // What is registered when the help opens: the shortcuts of the screen in front, as it is now.
  const [shortcuts] = useState<Shortcut[]>(listShortcuts);
  const shown = shortcuts.filter(
    (shortcut) =>
      filter.trim() === '' ||
      containsWords(searchable(t(shortcut.labelKey), shortcut.keys), filter),
  );
  // `listShortcuts` is already ordered: global first, then the other scopes by name, each in registration order.
  const groups: { scope: string; items: Shortcut[] }[] = [];
  for (const shortcut of shown) {
    const scope = shortcut.scope ?? 'global';
    const last = groups.at(-1);
    if (last?.scope === scope) last.items.push(shortcut);
    else groups.push({ scope, items: [shortcut] });
  }

  return (
    <div className="shortcut-help">
      <Input
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        placeholder={t('shortcuts.filter.field')}
        aria-label={t('shortcuts.filter.field')}
      />
      {groups.length === 0 ? <p className="shortcut-help__empty">{t('shortcuts.empty')}</p> : null}
      <div className="shortcut-help__groups">
        {groups.map(({ scope, items }) => {
          const heading = KNOWN_SCOPES.has(scope) ? t(`shortcuts.group.${scope}`) : scope;
          return (
            <section key={scope} className="shortcut-help__group" aria-label={heading}>
              <h3 className="shortcut-help__heading">{heading}</h3>
              <ul className="shortcut-list">
                {items.map((shortcut) => (
                  <li key={shortcut.id} className="shortcut-list__item">
                    <span>{t(shortcut.labelKey)}</span>
                    <Kbd keys={shortcut.keys} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** The keyboard cheat sheet: `?` opens it, and it lists, by group, whatever is registered at that moment. */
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
      className="shortcut-dialog"
    >
      {open ? <ShortcutList /> : null}
    </Dialog>
  );
}
