import {
  createPersonalTokenInput,
  DEFAULT_PERSONAL_TOKEN_DAYS,
  type MemberTokenDto,
  PERSONAL_TOKEN_LIFETIMES,
} from '@torch/shared/mcp-access';
import { allowedScopes, type McpScope } from '@torch/shared/mcp-scopes';
import type { Role } from '@torch/shared/permissions';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { Button } from '../../design/components/Button.tsx';
import { Dialog } from '../../design/components/Dialog.tsx';
import { Input } from '../../design/components/Input.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { adminFailureMessage } from '../../errors.ts';
import { createPersonalToken } from './api.ts';
import { CopyField } from './CopyField.tsx';
import { scopeNameKey, scopeSentenceKey } from './scope-names.ts';

/**
 * The dialog that makes a personal token. Its secret is shown once and lives in `CreatedToken`'s own state, which only
 * exists while the dialog is open: the body is not rendered when it is closed, so closing (the button, Escape, a click
 * outside) drops it. It is never passed up (`onCreated` gets the token row without it), sent through a cache, written
 * to storage or the address, or logged; an error never carries it.
 */
export function CreateTokenDialog({
  open,
  onOpenChange,
  workspaceId,
  memberRole,
  offeredScopes,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  memberRole: Role;
  offeredScopes: readonly McpScope[];
  /** A token was made. The list reads again; the secret is not in this call. */
  onCreated: (token: MemberTokenDto) => void;
}) {
  const t = useT();
  // What the body is doing decides what may close the dialog: nothing while the request runs (the answer would arrive
  // with nobody to show the secret to), and not a stray click outside once the secret is on screen.
  const [phase, setPhase] = useState<Phase>('form');
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && phase === 'busy') return;
        if (!next) setPhase('form');
        onOpenChange(next);
      }}
      title={t('connectApp.create.title')}
      closeOnOutsideClick={phase === 'form'}
    >
      {open ? (
        <CreateTokenBody
          onPhase={setPhase}
          workspaceId={workspaceId}
          memberRole={memberRole}
          offeredScopes={offeredScopes}
          onCreated={onCreated}
          onDone={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}

type Phase = 'form' | 'busy' | 'secret';

function CreateTokenBody({
  onPhase,
  workspaceId,
  memberRole,
  offeredScopes,
  onCreated,
  onDone,
}: {
  onPhase: (phase: Phase) => void;
  workspaceId: string;
  memberRole: Role;
  offeredScopes: readonly McpScope[];
  onCreated: (token: MemberTokenDto) => void;
  onDone: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  const choices = allowedScopes(memberRole, offeredScopes);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<McpScope[]>(choices.includes('read') ? ['read'] : []);
  const [days, setDays] = useState<number>(DEFAULT_PERSONAL_TOKEN_DAYS);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The only copy of the secret in the page. It is read by `CopyField` and by nothing else.
  const [secret, setSecret] = useState<string | null>(null);
  useEffect(() => {
    onPhase(secret !== null ? 'secret' : busy ? 'busy' : 'form');
  }, [secret, busy, onPhase]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!createPersonalTokenInput.shape.name.safeParse(name).success) {
      setError(t('connectApp.create.nameInvalid'));
      return;
    }
    if (scopes.length === 0) {
      setError(t('connectApp.create.scopesRequired'));
      return;
    }
    const input = createPersonalTokenInput.safeParse({ name, scopes, expiresInDays: days });
    if (!input.success) {
      setError(t('connectApp.create.nameInvalid'));
      return;
    }
    setBusy(true);
    try {
      const created = await createPersonalToken(workspaceId, input.data);
      setSecret(created.secret);
      onCreated(created.token);
    } catch (failure) {
      setError(adminFailureMessage(locale, failure));
    } finally {
      setBusy(false);
    }
  }

  if (secret !== null) {
    return (
      <div className="form" data-testid="token-created">
        <p className="form__warning">{t('connectApp.created.warning')}</p>
        <CopyField
          label={t('connectApp.created.label')}
          value={secret}
          copyLabel={t('connectApp.created.copy')}
          testId="token-secret"
        />
        <p className="form__hint">{t('connectApp.created.use')}</p>
        <div className="form__actions">
          <Button variant="primary" onClick={onDone}>
            {t('connectApp.created.done')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form className="form" onSubmit={submit} noValidate data-testid="token-form">
      <div className="form__row">
        <label className="form__label" htmlFor={`${ids}-name`}>
          {t('connectApp.create.name')}
        </label>
        <Input
          id={`${ids}-name`}
          autoComplete="off"
          value={name}
          invalid={error !== null && !createPersonalTokenInput.shape.name.safeParse(name).success}
          onChange={(event) => setName(event.target.value)}
        />
        <p className="form__hint">{t('connectApp.create.nameHint')}</p>
      </div>
      <fieldset className="form__row form__fieldset">
        <legend className="form__label">{t('connectApp.create.scopes')}</legend>
        <p className="form__hint">{t('connectApp.create.scopesHint')}</p>
        <ul className="checklist">
          {choices.map((scope) => (
            <li key={scope}>
              <label className="checklist__item scope-option">
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(event) =>
                    setScopes((current) =>
                      event.target.checked
                        ? [...current, scope]
                        : current.filter((other) => other !== scope),
                    )
                  }
                />
                <span>
                  <span className="scope-option__name">{t(scopeNameKey(scope))}</span>
                  <span className="scope-option__text">{t(scopeSentenceKey(scope))}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <div className="form__row">
        <label className="form__label" htmlFor={`${ids}-days`}>
          {t('connectApp.create.expiry')}
        </label>
        <select
          id={`${ids}-days`}
          className="field"
          value={String(days)}
          onChange={(event) => setDays(Number(event.target.value))}
        >
          {PERSONAL_TOKEN_LIFETIMES.map((value) => (
            <option key={value} value={value}>
              {t(`connectApp.expiry.${value}`)}
            </option>
          ))}
        </select>
      </div>
      {error ? (
        <p className="form__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form__actions">
        <Button type="submit" variant="primary" loading={busy}>
          {busy ? t('connectApp.create.busy') : t('connectApp.create.submit')}
        </Button>
      </div>
    </form>
  );
}
