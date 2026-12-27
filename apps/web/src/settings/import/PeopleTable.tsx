import type { ImportReport } from '@torch/shared/import-access';
import { inviteCreateInput } from '@torch/shared/mutations/admin';
import { type FormEvent, useId, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { Input } from '../../design/components/Input.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import type { Pending } from './pending.ts';

const emailInput = inviteCreateInput.shape.email;

type Person = ImportReport['people'][number];

// How a person was matched is always said. That a matched person cannot sign in (yet) is said next to it: a person who never
// signed in here is the usual case, and "was my address used?" has to stay answerable.
const howKey = (person: Person): string => `import.people.how.${person.how}`;
const cannotSignIn = (person: Person): boolean =>
  person.active === false && person.how !== 'new' && person.how !== 'service';

/**
 * The people of the other tool: who is matched, who will be created and invited, who cannot sign in. A person who is not matched
 * can be given the address they have here; that changes the matching, so it is kept for the next check, not sent at once. Names are text.
 */
export function PeopleTable({
  report,
  pending,
  onAddress,
  onRemoveAddress,
  readOnly,
}: {
  report: ImportReport;
  /** The addresses already typed and waiting for the next check. */
  pending: Pending;
  onAddress: (externalId: string, email: string) => void;
  onRemoveAddress: (externalId: string) => void;
  readOnly?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const shown = report.people.length;
  if (shown === 0) return null;
  const hasNew = report.people.some((person) => person.how === 'new');
  return (
    <>
      {hasNew ? <p className="settings-note">{t('import.people.toInvite')}</p> : null}
      <div className="table-wrap">
        <table className="table import-people" aria-label={t('import.report.people.title')}>
          <thead>
            <tr>
              <th scope="col">{t('import.people.name')}</th>
              <th scope="col">{t('import.people.status')}</th>
            </tr>
          </thead>
          <tbody>
            {report.people.map((person) => (
              <tr key={person.externalId}>
                <th scope="row">{person.name}</th>
                <td>
                  <span>{t(howKey(person))}</span>
                  {cannotSignIn(person) ? (
                    <span className="import-people__note">
                      {' '}
                      · {t('import.people.cannotSignIn')}
                    </span>
                  ) : null}
                  {person.how === 'new' && !readOnly ? (
                    pending.addresses[person.externalId] ? (
                      <p className="import-people__kept">
                        {t('import.people.address.kept', {
                          email: pending.addresses[person.externalId] ?? '',
                        })}{' '}
                        <Button size="sm" onClick={() => onRemoveAddress(person.externalId)}>
                          {t('import.people.address.remove')}
                        </Button>
                      </p>
                    ) : (
                      <AddressForm person={person} onAddress={onAddress} />
                    )
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {report.peopleTotal > shown ? (
        <p className="settings-note">
          {t('import.people.shown', {
            shown: new Intl.NumberFormat(locale).format(shown),
            total: new Intl.NumberFormat(locale).format(report.peopleTotal),
          })}
        </p>
      ) : null}
    </>
  );
}

function AddressForm({
  person,
  onAddress,
}: {
  person: Person;
  onAddress: (externalId: string, email: string) => void;
}) {
  const t = useT();
  const id = useId();
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = emailInput.safeParse(email);
    if (!parsed.success) {
      setError(t('import.people.address.invalid'));
      return;
    }
    setError(null);
    onAddress(person.externalId, parsed.data);
  }

  return (
    <form className="import-people__address" onSubmit={submit} noValidate>
      <label className="visually-hidden" htmlFor={id}>
        {t('import.people.address.for', { name: person.name })}
      </label>
      <Input
        id={id}
        type="email"
        autoComplete="off"
        value={email}
        invalid={error !== null}
        onChange={(event) => setEmail(event.target.value)}
      />
      <Button type="submit" size="sm">
        {t('import.people.address.apply')}
      </Button>
      {error ? (
        <p className="form__error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
