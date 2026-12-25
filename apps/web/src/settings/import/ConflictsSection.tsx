import { tn } from '@torch/shared/i18n';
import { useId } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import type { NoteGroup } from './useNoteGroups.ts';

const text = (value: unknown): string =>
  typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);

/**
 * The fields changed on both sides since the last import, with both values side by side, and the one choice that decides them
 * for the next import: keep what is here, or take Linear's. The values are text from both tools, shown as text.
 */
export function ConflictsSection({
  group,
  conflicts,
  onConflictsChange,
  onMore,
  readOnly,
}: {
  group: NoteGroup | undefined;
  conflicts: 'keep_local' | 'take_source';
  onConflictsChange: (value: 'keep_local' | 'take_source') => void;
  onMore: (code: string) => void;
  /** After an import the choice is for the next one; it is still shown. */
  readOnly?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  if (!group || (group.notes.length === 0 && group.hidden === 0)) return null;
  return (
    <section className="settings-section" aria-labelledby={`${ids}-title`}>
      <h3 className="settings-section__title" id={`${ids}-title`}>
        {t('import.report.conflicts.title')}
      </h3>
      <p className="settings-note">{t('import.conflicts.hint')}</p>
      {group.notes.length > 0 ? (
        <div className="table-wrap">
          <table className="table" aria-label={t('import.report.conflicts.title')}>
            <thead>
              <tr>
                <th scope="col">{t('import.conflicts.object')}</th>
                <th scope="col">{t('import.conflicts.field')}</th>
                <th scope="col">{t('import.conflicts.here')}</th>
                <th scope="col">{t('import.conflicts.source')}</th>
              </tr>
            </thead>
            <tbody>
              {group.notes.map((note) => (
                <tr key={note.id}>
                  <td>{note.identifier ?? ''}</td>
                  <td>{text(note.data.field)}</td>
                  <td className="import-value">{text(note.data.here)}</td>
                  <td className="import-value">{text(note.data.source)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {group.nextCursor !== null ? (
        <Button size="sm" loading={group.loadingMore} onClick={() => onMore(group.code)}>
          {t('import.report.more')}
        </Button>
      ) : null}
      {group.hidden > 0 ? (
        <p className="settings-note">
          {tn(
            locale,
            group.notes.length > 0 ? 'import.report.hidden.more' : 'import.report.hidden.only',
            group.hidden,
          )}
        </p>
      ) : null}
      <fieldset className="form__row form__fieldset" disabled={readOnly}>
        <legend className="form__label">{t('import.conflicts.choice')}</legend>
        <label className="checklist__item">
          <input
            type="radio"
            name={`${ids}-choice`}
            checked={conflicts === 'keep_local'}
            onChange={() => onConflictsChange('keep_local')}
          />
          <span>{t('import.conflicts.keep')}</span>
        </label>
        <label className="checklist__item">
          <input
            type="radio"
            name={`${ids}-choice`}
            checked={conflicts === 'take_source'}
            onChange={() => onConflictsChange('take_source')}
          />
          <span>{t('import.conflicts.take')}</span>
        </label>
      </fieldset>
    </section>
  );
}
