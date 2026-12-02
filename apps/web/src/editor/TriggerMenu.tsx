// The list under the editor that a `/`, `@` or `#` opens. It takes any list of entries: the editor decides what they are
// and what accepting one does. Focus never leaves the text field (the entries are pointed at with `aria-activedescendant`,
// and a press on an entry does not take the focus), so typing carries on while the list is open.
import { cx } from '../design/cx.ts';

export type MenuEntry = {
  id: string;
  label: string;
  /** A smaller second line or a trailing word: the handle of a person, the title of an issue. */
  detail?: string;
};

/** The DOM id of one entry, for `aria-activedescendant`. */
export const entryId = (menuId: string, entry: MenuEntry): string => `${menuId}-${entry.id}`;

export function TriggerMenu({
  id,
  label,
  entries,
  active,
  notice,
  noticeTone,
  onPick,
  onHover,
}: {
  id: string;
  label: string;
  entries: readonly MenuEntry[];
  active: number;
  /** A line under the entries that is not one of them ("People can't be loaded"). */
  notice?: string | undefined;
  noticeTone?: 'error' | undefined;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div className="md-menu" data-testid="editor-menu">
      <div role="listbox" id={id} aria-label={label} className="md-menu__list">
        {entries.map((entry, index) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: the keys are handled by the text field the entries belong to.
          <div
            key={entry.id}
            id={entryId(id, entry)}
            role="option"
            aria-selected={index === active}
            tabIndex={-1}
            className="md-menu__entry"
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => onHover(index)}
            onClick={() => onPick(index)}
          >
            <span className="md-menu__label">{entry.label}</span>
            {entry.detail ? <span className="md-menu__detail">{entry.detail}</span> : null}
          </div>
        ))}
      </div>
      {notice ? (
        <p className={cx('md-menu__notice', noticeTone === 'error' && 'md-menu__notice--error')}>
          {notice}
        </p>
      ) : null}
    </div>
  );
}
