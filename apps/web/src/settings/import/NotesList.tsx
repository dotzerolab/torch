import { tn } from '@torch/shared/i18n';
import { IMPORT_KINDS, type ImportKind, type ImportNoteView } from '@torch/shared/import-access';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { navigate } from '../../navigation.ts';
import { usePagedLines } from './paging.ts';
import type { CodeCount, NoteGroup } from './useNoteGroups.ts';

const isKind = (value: unknown): value is ImportKind =>
  typeof value === 'string' && (IMPORT_KINDS as readonly string[]).includes(value);

/** The objects a file can be opened from, once they exist here. The others have no page of their own by id. */
const OWNER_PAGE: Record<string, { href: (id: string) => string; labelKey: string } | undefined> = {
  project: { href: (id) => `/projects/${id}`, labelKey: 'import.note.openProject' },
  initiative: { href: (id) => `/initiatives/${id}`, labelKey: 'import.note.openInitiative' },
};

/**
 * One line of a report. Everything that came from the other tool (a name, an identifier) is a text node: no Markdown, no HTML,
 * no link made from it. A note about a file has no team and no address: it points at the object that holds the file, by its type
 * and its id here, and only once the import has made that object.
 */
export function NoteLine({
  note,
  imported,
}: {
  note: ImportNoteView;
  /** The import has run: the objects exist here, so a file's owner can be opened. */
  imported: boolean;
}) {
  const t = useT();
  const kind = isKind(note.kind) ? note.kind : null;
  const label = note.identifier ?? (kind ? capital(t(`import.kind1.${kind}`)) : '');
  const ownerType = typeof note.data.ownerType === 'string' ? note.data.ownerType : null;
  const ownerId = typeof note.data.ownerId === 'string' ? note.data.ownerId : null;
  const page = imported && ownerType && ownerId ? OWNER_PAGE[ownerType] : undefined;
  return (
    <li className="import-note" data-code={note.code}>
      {label ? <span className="import-note__label">{label}</span> : null}
      <span className="import-note__text">{sentenceOf(t, note)}</span>
      {page && ownerId ? (
        <a
          className="import-note__open"
          href={page.href(ownerId)}
          onClick={(event) => {
            event.preventDefault();
            navigate(page.href(ownerId));
          }}
        >
          {t(page.labelKey)}
        </a>
      ) : null}
    </li>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The key of the sentence of a line: a few codes say more when their data does (a cut text kept whole as a file). */
function sentenceKey(note: ImportNoteView): string {
  if (note.code === 'value_shortened') {
    if (note.data.file === true) return 'import.note.value_shortened.file';
    if (note.data.field === 'title') return 'import.note.value_shortened.cutTitle';
  }
  return `import.note.${note.code}`;
}

function sentenceOf(t: (key: string) => string, note: ImportNoteView): string {
  const key = sentenceKey(note);
  const text = t(key);
  return text === key ? t('import.note.unknown') : text;
}

/** The lines of a group, ten at a time, with "Show more" and how many lines are about teams the reader cannot see. */
function GroupBody({
  group,
  hidden,
  imported,
  onMore,
}: {
  group: NoteGroup | undefined;
  hidden: number;
  imported: boolean;
  onMore: (code: string) => Promise<void>;
}) {
  const t = useT();
  const locale = useLocale();
  const { lines, canMore, showMore, loadingMore } = usePagedLines(group, onMore);
  return (
    <>
      {group === undefined ? (
        <p className="settings-note" aria-busy="true">
          {t('import.report.loading')}
        </p>
      ) : null}
      {group?.failed ? <p className="form__error">{t('import.report.group.failed')}</p> : null}
      {lines.length > 0 ? (
        <ul className="import-notes">
          {lines.map((note) => (
            <NoteLine key={note.id} note={note} imported={imported} />
          ))}
        </ul>
      ) : null}
      {canMore ? (
        <Button size="sm" loading={loadingMore} onClick={() => void showMore()}>
          {t('import.report.more')}
        </Button>
      ) : null}
      {hidden > 0 ? (
        <p className="settings-note import-group__hidden">
          {tn(locale, 'import.report.hidden.more', hidden)}
        </p>
      ) : null}
    </>
  );
}

/**
 * One kind of line of a report. A group that blocks the import is open from the start; every other group is one closed line
 * with its title and its number of lines, and its lines are read only when it is opened. A group whose lines are all about teams
 * the reader cannot see has nothing to open: it says how many, as a number.
 */
export function NoteGroupView({
  code,
  count,
  group,
  imported,
  open,
  onOpen,
  onMore,
}: {
  code: string;
  count: CodeCount;
  group: NoteGroup | undefined;
  imported: boolean;
  /** Open from the start, with no way to close it. */
  open: boolean;
  onOpen: (code: string) => void;
  onMore: (code: string) => Promise<void>;
}) {
  const t = useT();
  const locale = useLocale();
  const titleKey = `import.note.${code}.title`;
  const title = t(titleKey) === titleKey ? t('import.note.unknown') : t(titleKey);
  if (count.visible === 0) {
    return count.hidden > 0 ? (
      <section className="import-group" data-code={code} aria-label={title}>
        <h4 className="import-group__title">{title}</h4>
        <p className="settings-note import-group__hidden">
          {tn(locale, 'import.report.hidden.only', count.hidden)}
        </p>
      </section>
    ) : null;
  }
  const size = tn(locale, 'import.report.group.size', count.visible);
  if (open) {
    return (
      <section className="import-group" data-code={code} aria-label={title}>
        <h4 className="import-group__title">
          {title}
          <span className="import-group__size">{size}</span>
        </h4>
        <GroupBody group={group} hidden={count.hidden} imported={imported} onMore={onMore} />
      </section>
    );
  }
  return (
    <details
      className="import-group import-group--closed"
      data-code={code}
      onToggle={(event) => {
        if (event.currentTarget.open) onOpen(code);
      }}
    >
      <summary className="import-group__title">
        {title}
        <span className="import-group__size">{size}</span>
      </summary>
      <GroupBody group={group} hidden={count.hidden} imported={imported} onMore={onMore} />
    </details>
  );
}

/** The groups of a set of codes, in the order of the codes; a code with no line and nothing hidden shows nothing. */
export function NoteGroups({
  codes,
  groups,
  countOf,
  imported,
  open,
  onOpen,
  onMore,
}: {
  codes: readonly string[];
  groups: Record<string, NoteGroup | undefined>;
  countOf: (code: string) => CodeCount;
  imported: boolean;
  open?: boolean;
  onOpen: (code: string) => void;
  onMore: (code: string) => Promise<void>;
}) {
  return (
    <>
      {codes.map((code) => (
        <NoteGroupView
          key={code}
          code={code}
          count={countOf(code)}
          group={groups[code]}
          imported={imported}
          open={open ?? false}
          onOpen={onOpen}
          onMore={onMore}
        />
      ))}
    </>
  );
}
