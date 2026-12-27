import type { ImportConnectAnswer, ImportConnectionView } from '@torch/shared/import-access';
import { type FormEvent, useId, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { Input } from '../../design/components/Input.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { connectToLinear } from './api.ts';
import { FailureNote } from './FailureNote.tsx';
import { type Failure, failureOf } from './messages.ts';

const dayOf = (locale: string, iso: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

/** The key as the server takes it: 20 to 200 visible characters, no spaces. */
const KEY_SHAPE = /^[\x21-\x7e]{20,200}$/;

/**
 * Step one: what will happen, how to make a key, and the field for it.
 *
 * The key lives in this component's state and nowhere else: not in a cache, a store, the address, the storage or a log. It
 * is taken out of the field the moment the request is sent (the page never holds it while it waits, and a refusal leaves
 * nothing to clean up), it is never passed up (`onConnected` gets the answer, which does not hold it) and no message is
 * built from anything the server says about it.
 */
export function ConnectStep({
  workspaceId,
  workspaceName,
  connection,
  disabled = false,
  variant = 'start',
  onConnected,
}: {
  workspaceId: string;
  /** The workspace the data will be written into: said above the key, so a person with two workspaces sees it before sending. */
  workspaceName: string;
  /** A connection that is already open: the page says whose it is and asks for the key again to list the teams. */
  connection?: ImportConnectionView | null;
  /** The server cannot send a key (certificate checks are off): the field is there, the button is not. */
  disabled?: boolean;
  /** `resume`: the key goes on a run that is paused; no explanation of the import, and no teams to choose from. */
  variant?: 'start' | 'resume';
  onConnected: (answer: ImportConnectAnswer) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || disabled) return;
    // Out of the field first: whatever happens next, the page holds no copy of it but the one in flight.
    const typed = key.trim();
    setKey('');
    setFailure(null);
    if (!KEY_SHAPE.test(typed)) {
      setFailure({ message: t('import.connect.invalid'), signIn: false });
      return;
    }
    setBusy(true);
    try {
      onConnected(await connectToLinear(workspaceId, typed));
    } catch (error) {
      setFailure(failureOf(locale, error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="import-step" data-testid="import-connect">
      {variant === 'start' ? (
        <section className="settings-section" aria-labelledby={`${ids}-what`}>
          <h3 className="settings-section__title" id={`${ids}-what`}>
            {t('import.connect.what.title')}
          </h3>
          <ol className="import-what">
            <li>{t('import.connect.what.read')}</li>
            <li>{t('import.connect.what.check')}</li>
            <li>{t('import.connect.what.import')}</li>
          </ol>
        </section>
      ) : null}

      <section className="settings-section" aria-labelledby={`${ids}-key`}>
        {variant === 'start' ? (
          <>
            <h3 className="settings-section__title" id={`${ids}-key`}>
              {t('import.connect.key.title')}
            </h3>
            <p className="settings-note">{t('import.connect.key.how')}</p>
            <p className="import-target" data-testid="import-target">
              {t('import.connect.target', { workspace: workspaceName })}
            </p>
          </>
        ) : null}
        {connection ? (
          <p className="settings-note" data-testid="import-open-connection">
            {t('import.connect.connected', {
              org: connection.orgName,
              name: connection.keyOwnerName,
            })}{' '}
            {t('import.connect.keyUntil', { date: dayOf(locale, connection.expiresAt) })}{' '}
            {t('import.connect.typeAgain')}
          </p>
        ) : null}
        <form className="form" onSubmit={submit} noValidate data-testid="import-key-form">
          <div className="form__row">
            <label className="form__label" htmlFor={`${ids}-field`}>
              {t('import.connect.field')}
            </label>
            <Input
              id={`${ids}-field`}
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
            <p className="form__hint">{t('import.connect.field.hint')}</p>
          </div>
          <FailureNote failure={failure} />
          <div className="form__actions">
            <Button type="submit" variant="primary" loading={busy} disabled={disabled}>
              {busy
                ? t('import.connect.busy')
                : t(variant === 'resume' ? 'import.resume.submit' : 'import.connect.submit')}
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}
