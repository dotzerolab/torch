import { tn } from '@torch/shared/i18n';
import { IMPORT_KINDS, type ImportKind, type ImportNoteView } from '@torch/shared/import-access';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { navigate } from '../../navigation.ts';
import type { NoteGroup } from './useNoteGroups.ts';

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

/** The lines of one code: its title, the lines read so far, "show more", and how many lines are about teams the reader cannot see. */
export function NoteGroupView({
  group,
  imported,
  onMore,
}: {
  group: NoteGroup;
  imported: boolean;
  onMore: (code: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const shown = group.notes.length;
  const titleKey = `import.note.${group.code}.title`;
  const title = t(titleKey) === titleKey ? t('import.note.unknown') : t(titleKey);
  const size =
    group.nextCursor !== null
      ? t('import.report.group.sizeMore', { count: String(shown) })
      : tn(locale, 'import.report.group.size', shown);
  return (
    <section className="import-group" data-code={group.code} aria-label={title}>
      <h4 className="import-group__title">
        {title}
        {shown > 0 ? <span className="import-group__size">{size}</span> : null}
      </h4>
      {shown > 0 ? (
        <ul className="import-notes">
          {group.notes.map((note) => (
            <NoteLine key={note.id} note={note} imported={imported} />
          ))}
        </ul>
      ) : null}
      {group.nextCursor !== null ? (
        <Button size="sm" loading={group.loadingMore} onClick={() => onMore(group.code)}>
          {t('import.report.more')}
        </Button>
      ) : null}
      {group.hidden > 0 ? (
        <p className="settings-note import-group__hidden">
          {tn(
            locale,
            shown > 0 ? 'import.report.hidden.more' : 'import.report.hidden.only',
            group.hidden,
          )}
        </p>
      ) : null}
    </section>
  );
}

/** The groups of a set of codes, in the order of the codes; a code with no line and nothing hidden shows nothing. */
export function NoteGroups({
  codes,
  groups,
  imported,
  onMore,
}: {
  codes: readonly string[];
  groups: Record<string, NoteGroup | undefined>;
  imported: boolean;
  onMore: (code: string) => void;
}) {
  return (
    <>
      {codes.map((code) => {
        const group = groups[code];
        return group && (group.notes.length > 0 || group.hidden > 0) ? (
          <NoteGroupView key={code} group={group} imported={imported} onMore={onMore} />
        ) : null;
      })}
    </>
  );
}
