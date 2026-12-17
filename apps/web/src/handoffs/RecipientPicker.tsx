// Who a handoff goes to: the people `GET /team` lists (the server already leaves out service accounts, deactivated people
// and, for a guest, everybody they cannot see), filtered by what is typed, ticked one by one.
import { HANDOFF_LIMITS } from '@torch/shared/handoff';
import { useState } from 'react';
import { Input } from '../design/components/Input.tsx';
import { useT } from '../design/locale.tsx';
import { fold } from '../palette/fold.ts';
import type { TeamPerson } from './api.ts';

export function RecipientPicker({
  people,
  selected,
  onChange,
  disabled = false,
}: {
  people: TeamPerson[];
  selected: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const words = fold(query).split(/\s+/).filter(Boolean);
  const shown = people.filter((person) => {
    const text = fold(`${person.name} ${person.handle}`);
    return words.every((word) => text.includes(word));
  });
  const full = selected.length >= HANDOFF_LIMITS.recipients;
  const toggle = (id: string) =>
    onChange(selected.includes(id) ? selected.filter((one) => one !== id) : [...selected, id]);

  return (
    <fieldset className="composer__people" disabled={disabled}>
      <legend className="composer__label">{t('handoff.compose.to')}</legend>
      <Input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label={t('handoff.compose.find')}
        placeholder={t('handoff.compose.find')}
      />
      {full ? (
        <p className="composer__hint">
          {t('handoff.compose.people.max', { max: String(HANDOFF_LIMITS.recipients) })}
        </p>
      ) : null}
      {people.length === 0 ? (
        <p className="composer__hint">{t('handoff.compose.people.none')}</p>
      ) : shown.length === 0 ? (
        <p className="composer__hint">{t('handoff.compose.people.nomatch')}</p>
      ) : (
        <ul className="composer__list">
          {shown.map((person) => {
            const checked = selected.includes(person.id);
            return (
              <li key={person.id}>
                <label className="composer__person">
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={person.name}
                    disabled={!checked && full}
                    onChange={() => toggle(person.id)}
                  />
                  <span>{person.name}</span>
                  <span className="composer__handle">@{person.handle}</span>
                  {person.activated ? null : (
                    <span className="composer__handle">
                      {' · '}
                      {t('handoff.compose.people.notActivated')}
                    </span>
                  )}
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </fieldset>
  );
}
