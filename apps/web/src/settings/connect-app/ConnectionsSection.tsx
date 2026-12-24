import type { McpGrantDto } from '@torch/shared/mcp-access';
import { useState } from 'react';
import { Badge } from '../../design/components/Badge.tsx';
import { Button } from '../../design/components/Button.tsx';
import { useToast } from '../../design/components/Toast.tsx';
import { useT } from '../../design/locale.tsx';
import { revokeMcpConnection } from './api.ts';
import { ConfirmEnd, type EndRequest } from './ConfirmEnd.tsx';
import { liveFirst, useDateFormat } from './format.ts';
import { scopeNameKey } from './scope-names.ts';

/**
 * The connections (apps the person let in through the consent page) of the person on screen: which app, where it returns
 * to, what it may do and when it was used. Ending one asks first and ends its tokens too.
 */
export function ConnectionsSection({
  workspaceId,
  connections,
  viewedName,
  onChanged,
}: {
  workspaceId: string;
  connections: McpGrantDto[];
  /** The member whose connections these are when it is not the signed-in person; null for one's own. */
  viewedName: string | null;
  /** The list changed on the server: read it again. */
  onChanged: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const date = useDateFormat();
  const [asking, setAsking] = useState<EndRequest | null>(null);
  const now = Date.now();

  function askToDisconnect(row: McpGrantDto) {
    setAsking({
      title: t('connectApp.disconnect.title', { name: row.clientName }),
      body: viewedName
        ? t('connectApp.disconnect.bodyOther', { name: row.clientName, member: viewedName })
        : t('connectApp.disconnect.body', { name: row.clientName }),
      confirmLabel: t('connectApp.disconnect.confirm'),
      run: async () => {
        await revokeMcpConnection(workspaceId, row.id);
        onChanged();
        toast.show({ message: t('connectApp.disconnect.done', { name: row.clientName }) });
      },
    });
  }

  return (
    <section
      className="settings-section"
      aria-labelledby="connections-title"
      data-testid="connections"
    >
      <h3 className="settings-section__title" id="connections-title">
        {t('connectApp.connections.title')}
      </h3>
      {viewedName ? null : <p className="settings-note">{t('connectApp.connections.intro')}</p>}

      {connections.length === 0 ? (
        <p className="settings-note">{t('connectApp.connections.none')}</p>
      ) : (
        <ul className="access-list">
          {liveFirst(
            connections,
            (row) => row.revokedAt !== null || new Date(row.expiresAt).getTime() <= now,
          ).map((row) => {
            const revoked = row.revokedAt !== null;
            const expired = !revoked && new Date(row.expiresAt).getTime() <= now;
            const ended = revoked || expired;
            return (
              <li
                key={row.id}
                className="access-row"
                data-testid={`connection-${row.id}`}
                {...(ended ? { 'data-ended': 'true' } : {})}
              >
                <div className="access-row__main">
                  <span className="access-row__name">{row.clientName}</span>
                  {row.clientKind === 'dcr' ? (
                    <Badge tone="warning">{t('oauth.consent.unverified')}</Badge>
                  ) : null}
                  <span className="access-row__mono">
                    {t('connectApp.conn.returnsTo', { host: row.redirectHost })}
                  </span>
                  <span className="access-row__badges">
                    {row.scopes.map((scope) => (
                      <Badge key={scope}>{t(scopeNameKey(scope))}</Badge>
                    ))}
                  </span>
                </div>
                <div className="access-row__meta">
                  <span>{t('connectApp.row.connected', { date: date(row.createdAt) })}</span>
                  {revoked ? (
                    <span>
                      {t('connectApp.row.disconnected', { date: date(row.revokedAt as string) })}
                    </span>
                  ) : expired ? (
                    <span>{t('connectApp.row.expired', { date: date(row.expiresAt) })}</span>
                  ) : null}
                  {row.lastUsedAt ? (
                    <span>{t('connectApp.row.lastUsed', { date: date(row.lastUsedAt) })}</span>
                  ) : (
                    <span>{t('connectApp.row.neverUsed')}</span>
                  )}
                </div>
                {ended ? (
                  <span aria-hidden="true" />
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('connectApp.disconnect.action', { name: row.clientName })}
                    onClick={() => askToDisconnect(row)}
                  >
                    {t('connectApp.disconnect.button')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmEnd request={asking} onClose={() => setAsking(null)} />
    </section>
  );
}
