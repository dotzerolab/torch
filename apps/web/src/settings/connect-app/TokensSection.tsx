import type { MemberTokenDto } from '@torch/shared/mcp-access';
import type { McpScope } from '@torch/shared/mcp-scopes';
import type { Role } from '@torch/shared/permissions';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '../../design/components/Badge.tsx';
import { Button } from '../../design/components/Button.tsx';
import { useToast } from '../../design/components/Toast.tsx';
import { useT } from '../../design/locale.tsx';
import { revokePersonalToken } from './api.ts';
import { ConfirmEnd, type EndRequest } from './ConfirmEnd.tsx';
import { CreateTokenDialog } from './CreateTokenDialog.tsx';
import { liveFirst, useDateFormat } from './format.ts';
import { scopeNameKey } from './scope-names.ts';

/**
 * The personal tokens of the person on screen (the signed-in person, or the member an owner or admin chose): what they are
 * called, how they start, what they may do and when they end. Never a secret: it was shown once, when the token was made.
 */
export function TokensSection({
  workspaceId,
  memberRole,
  offeredScopes,
  tokens,
  viewedName,
  canCreate,
  onChanged,
}: {
  workspaceId: string;
  /** The signed-in person's role (it decides which scopes a new token may hold). */
  memberRole: Role;
  offeredScopes: readonly McpScope[];
  tokens: MemberTokenDto[];
  /** The member whose tokens these are when it is not the signed-in person; null for one's own. */
  viewedName: string | null;
  canCreate: boolean;
  /** The list changed on the server: read it again. */
  onChanged: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const date = useDateFormat();
  const [creating, setCreating] = useState(false);
  const [asking, setAsking] = useState<EndRequest | null>(null);
  const now = Date.now();

  function askToRevoke(row: MemberTokenDto) {
    const shown = `${row.prefix}…`;
    setAsking({
      title: t('connectApp.revoke.title', { name: row.name }),
      body: viewedName
        ? t('connectApp.revoke.bodyOther', { member: viewedName, prefix: shown })
        : t('connectApp.revoke.body', { prefix: shown }),
      confirmLabel: t('connectApp.revoke.confirm'),
      run: async () => {
        await revokePersonalToken(workspaceId, row.id);
        onChanged();
        toast.show({ message: t('connectApp.revoke.done', { name: row.name }) });
      },
    });
  }

  return (
    <section className="settings-section" aria-labelledby="tokens-title" data-testid="tokens">
      <div className="settings-page__head">
        <h3 className="settings-section__title" id="tokens-title">
          {t('connectApp.tokens.title')}
        </h3>
        {canCreate ? (
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            <Plus size={14} aria-hidden="true" />
            {t('connectApp.tokens.create')}
          </Button>
        ) : null}
      </div>
      {viewedName ? null : <p className="settings-note">{t('connectApp.tokens.intro')}</p>}

      {tokens.length === 0 ? (
        <p className="settings-note">{t('connectApp.tokens.none')}</p>
      ) : (
        <ul className="access-list">
          {liveFirst(
            tokens,
            (row) => row.revokedAt !== null || new Date(row.expiresAt).getTime() <= now,
          ).map((row) => {
            const revoked = row.revokedAt !== null;
            const expired = !revoked && new Date(row.expiresAt).getTime() <= now;
            const ended = revoked || expired;
            return (
              <li
                key={row.id}
                className="access-row"
                data-testid={`token-${row.id}`}
                {...(ended ? { 'data-ended': 'true' } : {})}
              >
                <div className="access-row__main">
                  <span className="access-row__name">{row.name}</span>
                  <span className="access-row__mono">{row.prefix}…</span>
                  <span className="access-row__badges">
                    {row.scopes.map((scope) => (
                      <Badge key={scope}>{t(scopeNameKey(scope))}</Badge>
                    ))}
                  </span>
                </div>
                <div className="access-row__meta">
                  <span>{t('connectApp.row.created', { date: date(row.createdAt) })}</span>
                  {revoked ? (
                    <span>
                      {t('connectApp.row.revoked', { date: date(row.revokedAt as string) })}
                    </span>
                  ) : expired ? (
                    <span>{t('connectApp.row.expired', { date: date(row.expiresAt) })}</span>
                  ) : (
                    <span>{t('connectApp.row.expires', { date: date(row.expiresAt) })}</span>
                  )}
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
                    aria-label={t('connectApp.revoke.action', { name: row.name })}
                    onClick={() => askToRevoke(row)}
                  >
                    {t('connectApp.revoke.button')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <CreateTokenDialog
        open={creating}
        onOpenChange={setCreating}
        workspaceId={workspaceId}
        memberRole={memberRole}
        offeredScopes={offeredScopes}
        onCreated={() => onChanged()}
      />
      <ConfirmEnd request={asking} onClose={() => setAsking(null)} />
    </section>
  );
}
