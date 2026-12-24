import { canSeeAllMcpAccess } from '@torch/shared/permissions';
import { useId, useState } from 'react';
import type { SessionWorkspace } from '../../auth/useSession.ts';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { adminFailureMessage } from '../../errors.ts';
import { actorOf } from '../access.ts';
import { adminApi } from '../admin-api.ts';
import { useRest } from '../useRest.ts';
import { fetchMcpAccess, fetchMcpStatus, type McpStatus } from './api.ts';
import { CallsSection } from './CallsSection.tsx';
import { ConnectionsSection } from './ConnectionsSection.tsx';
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

/** Who the sections below show: the signed-in person, or (owners and admins) another member. */
type Viewed = { id: string; name: string | null };

/**
 * What the person on screen holds: personal tokens, connections and calls. Owners and admins may pick another member to
 * look at theirs, read and end only: the picker is not rendered for anybody else, and the server refuses it anyway.
 */
function AccessPanel({ workspace, status }: { workspace: SessionWorkspace; status: McpStatus }) {
  const t = useT();
  const [viewed, setViewed] = useState<Viewed>({ id: workspace.memberId, name: null });
  const canPick = canSeeAllMcpAccess(actorOf(workspace));
  return (
    <>
      {canPick ? (
        <section className="settings-section">
          <MemberPicker workspace={workspace} value={viewed.id} onChange={setViewed} />
          {viewed.name ? (
            <p className="settings-note" data-testid="viewing-other">
              {t('connectApp.member.viewing', { name: viewed.name })}
            </p>
          ) : null}
        </section>
      ) : null}
      {/* A fresh panel for every member: nothing of the last one's lists stays on screen. */}
      <AccessOf key={viewed.id} workspace={workspace} status={status} viewed={viewed} />
    </>
  );
}

function MemberPicker({
  workspace,
  value,
  onChange,
}: {
  workspace: SessionWorkspace;
  value: string;
  onChange: (viewed: Viewed) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const list = useRest(() => adminApi.members(workspace.id));
  if (list.state.status === 'error') {
    return (
      <p className="form__error" role="alert">
        {adminFailureMessage(locale, list.state.error)}
      </p>
    );
  }
  const others =
    list.state.status === 'ready'
      ? list.state.data.members.filter((member) => member.id !== workspace.memberId)
      : [];
  const nameOf = (member: (typeof others)[number]) =>
    member.deactivatedAt
      ? t('connectApp.member.deactivatedOption', { name: member.name })
      : member.name;
  return (
    <div className="form__row form--wide">
      <label className="form__label" htmlFor={id}>
        {t('connectApp.member.label')}
      </label>
      <select
        id={id}
        className="field"
        value={value}
        onChange={(event) => {
          const chosen = others.find((member) => member.id === event.target.value);
          onChange({ id: event.target.value, name: chosen ? chosen.name : null });
        }}
      >
        <option value={workspace.memberId}>{t('connectApp.member.self')}</option>
        {others.map((member) => (
          <option key={member.id} value={member.id}>
            {nameOf(member)}
          </option>
        ))}
      </select>
    </div>
  );
}

function AccessOf({
  workspace,
  status,
  viewed,
}: {
  workspace: SessionWorkspace;
  status: McpStatus;
  viewed: Viewed;
}) {
  const locale = useLocale();
  const own = viewed.id === workspace.memberId;
  const access = useRest(async () => {
    if (own) return fetchMcpAccess(workspace.id);
    const everybody = await fetchMcpAccess(workspace.id, { all: true });
    return {
      tokens: everybody.tokens.filter((row) => row.memberId === viewed.id),
      connections: everybody.connections.filter((row) => row.memberId === viewed.id),
    };
  });
  const reload = () => void access.reload();

  return (
    <>
      {access.state.status === 'error' ? (
        <p className="form__error" role="alert">
          {adminFailureMessage(locale, access.state.error)}
        </p>
      ) : null}
      {access.state.status === 'ready' ? (
        <>
          <TokensSection
            workspaceId={workspace.id}
            memberRole={workspace.role}
            offeredScopes={status.offeredScopes}
            tokens={access.state.data.tokens}
            viewedName={own ? null : viewed.name}
            canCreate={own}
            onChanged={reload}
          />
          {status.oauth || access.state.data.connections.length > 0 ? (
            <ConnectionsSection
              workspaceId={workspace.id}
              connections={access.state.data.connections}
              viewedName={own ? null : viewed.name}
              onChanged={reload}
            />
          ) : null}
        </>
      ) : null}
      <CallsSection workspaceId={workspace.id} memberId={own ? undefined : viewed.id} />
    </>
  );
}
