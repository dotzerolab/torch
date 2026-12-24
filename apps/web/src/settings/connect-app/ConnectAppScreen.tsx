import { useId, useState } from 'react';
import type { SessionWorkspace } from '../../auth/useSession.ts';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { adminFailureMessage } from '../../errors.ts';
import { useRest } from '../useRest.ts';
import { fetchMcpAccess, fetchMcpStatus, type McpStatus } from './api.ts';
import { CopyField } from './CopyField.tsx';
import { CONNECT_CLIENTS } from './clients.ts';
import { TokensSection } from './TokensSection.tsx';
import { useCopy } from './useCopy.ts';

/**
 * `/settings/connect-app`: how a person lets an app work in Torch as them. The operator may have turned it off (one
 * line and nothing else) or left sign-in from an app unset (only personal tokens). The server decides every call again;
 * this page only decides what to show.
 */
export function ConnectAppScreen({ workspace }: { workspace: SessionWorkspace }) {
  const t = useT();
  const locale = useLocale();
  const status = useRest(() => fetchMcpStatus(workspace.id));

  return (
    <div className="settings-page" data-testid="connect-app-page">
      <div className="settings-page__head">
        <div>
          <h2 className="settings-page__title">{t('connectApp.title')}</h2>
          <p className="settings-note">{t('connectApp.subtitle')}</p>
        </div>
      </div>

      {status.state.status === 'loading' ? (
        <p className="settings-note" aria-busy="true">
          {t('settings.loading')}
        </p>
      ) : null}
      {status.state.status === 'error' ? (
        <p className="form__error" role="alert">
          {adminFailureMessage(locale, status.state.error)}
        </p>
      ) : null}
      {status.state.status === 'ready' && !status.state.data.enabled ? (
        <p className="settings-note" data-testid="connect-app-off">
          {t('connectApp.off')}
        </p>
      ) : null}
      {status.state.status === 'ready' && status.state.data.enabled ? (
        <>
          <ConnectSection status={status.state.data} />
          <AccessPanel workspace={workspace} status={status.state.data} />
        </>
      ) : null}
    </div>
  );
}

/** The address, what an app may do, and the steps per app (or the operator's note when signing in is off). */
function ConnectSection({ status }: { status: McpStatus }) {
  const t = useT();
  const pickerId = useId();
  const [clientId, setClientId] = useState(CONNECT_CLIENTS[0]?.id ?? 'generic');
  const client =
    CONNECT_CLIENTS.find((candidate) => candidate.id === clientId) ?? CONNECT_CLIENTS[0];
  const snippet = useCopy();

  return (
    <>
      <section className="settings-section" aria-labelledby="connect-address-title">
        <h3 className="settings-section__title" id="connect-address-title">
          {t('connectApp.address.title')}
        </h3>
        <CopyField
          label={t('connectApp.address.label')}
          value={status.url}
          copyLabel={t('connectApp.address.copy')}
          testId="connect-app-url"
        />
        <p className="settings-note">{t('connectApp.actsAsYou')}</p>
      </section>

      {status.oauth && client ? (
        <section className="settings-section" aria-labelledby="connect-how-title">
          <h3 className="settings-section__title" id="connect-how-title">
            {t('connectApp.how.title')}
          </h3>
          <div className="form__row form--wide">
            <label className="form__label" htmlFor={pickerId}>
              {t('connectApp.how.picker')}
            </label>
            <select
              id={pickerId}
              className="field"
              value={client.id}
              onChange={(event) => setClientId(event.target.value)}
            >
              {CONNECT_CLIENTS.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {t(candidate.labelKey)}
                </option>
              ))}
            </select>
          </div>
          <ol className="connect-steps" aria-label={t('connectApp.how.steps')}>
            {client.steps.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ol>
          {client.snippet ? (
            <div className="snippet">
              <pre className="snippet__code">
                <code>{client.snippet.replaceAll('{url}', status.url)}</code>
              </pre>
              <Button
                size="sm"
                onClick={() =>
                  void snippet.copy(client.snippet?.replaceAll('{url}', status.url) ?? '')
                }
              >
                {snippet.state === 'copied' ? t('connectApp.copied') : t('connectApp.snippet.copy')}
              </Button>
              {snippet.state === 'failed' ? (
                <p className="form__error" role="alert">
                  {t('connectApp.copyFailed')}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
      {!status.oauth ? (
        <p className="settings-note" data-testid="connect-app-no-oauth">
          {t('connectApp.noOauth')}
        </p>
      ) : null}
    </>
  );
}

/** What the person on screen holds: their personal tokens (and, next, connections and calls). */
function AccessPanel({ workspace, status }: { workspace: SessionWorkspace; status: McpStatus }) {
  const locale = useLocale();
  const access = useRest(() => fetchMcpAccess(workspace.id));
  if (access.state.status === 'error') {
    return (
      <p className="form__error" role="alert">
        {adminFailureMessage(locale, access.state.error)}
      </p>
    );
  }
  if (access.state.status === 'loading') return null;
  return (
    <TokensSection
      workspaceId={workspace.id}
      memberRole={workspace.role}
      offeredScopes={status.offeredScopes}
      tokens={access.state.data.tokens}
      viewedName={null}
      canCreate
      onChanged={() => void access.reload()}
    />
  );
}
