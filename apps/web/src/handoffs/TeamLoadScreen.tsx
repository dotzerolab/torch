// Team load (`/team-load`): one row per person with the handoffs they have not finished (title, who sent it, since when),
// people with none first and marked Free. Titles only: the server sends no body or message. A guest has no team load:
// the address goes back to the Inbox.
import { useEffect, useMemo } from 'react';
import { Badge } from '../design/components/Badge.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { handoffErrorMessage } from '../inbox/errors.ts';
import { formatRelative } from '../inbox/format.ts';
import { usePolled } from '../inbox/usePolled.ts';
import { navigate } from '../navigation.ts';
import { useShell } from '../shell/ShellContext.ts';
import { fetchTeamLoad } from './api.ts';
import './report.css';

function Body({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { data, error, loading } = usePolled(`team-load:${workspaceId}`, () =>
    fetchTeamLoad(workspaceId),
  );
  // Free people first, then the most loaded; the server's order (name) breaks ties.
  const people = useMemo(() => {
    const rank = (count: number) => (count === 0 ? 0 : 1);
    return [...(data ?? [])].sort(
      (a, b) => rank(a.open.length) - rank(b.open.length) || b.open.length - a.open.length,
    );
  }, [data]);

  return (
    <section className="report" aria-label={t('nav.teamLoad')}>
      <header className="report__bar">
        <h2 className="report__title">{t('nav.teamLoad')}</h2>
      </header>
      {error && !data ? (
        <p className="report__note report__note--error" role="alert">
          {t('teamload.error')} {handoffErrorMessage(locale, error)}
        </p>
      ) : loading ? (
        <p className="report__note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : people.length === 0 ? (
        <EmptyState title={t('teamload.empty')} />
      ) : (
        <ul className="teamload" aria-label={t('teamload.list')}>
          {people.map((person) => (
            <li key={person.id} className="teamload__person" aria-label={person.name}>
              <div className="teamload__head">
                <strong>{person.name}</strong>
                {person.open.length === 0 ? (
                  <Badge tone="success">{t('teamload.free')}</Badge>
                ) : (
                  <span className="report__note">{tn('teamload.open', person.open.length)}</span>
                )}
              </div>
              {person.open.length > 0 ? (
                <ul className="teamload__open">
                  {person.open.map((item) => (
                    <li key={item.handoffId}>
                      <span className="teamload__title">{item.title}</span>{' '}
                      <span className="report__note">
                        {t('teamload.from', { name: item.sender.name })} ·{' '}
                        {formatRelative(locale, item.createdAt)}
                      </span>{' '}
                      <Badge tone={item.status === 'working' ? 'warning' : 'neutral'}>
                        {t(`handoff.status.${item.status}`)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function TeamLoadScreen() {
  const { workspace } = useShell();
  const guest = workspace.role === 'guest';
  useEffect(() => {
    if (guest) navigate('/inbox', { replace: true });
  }, [guest]);
  return guest ? null : <Body workspaceId={workspace.id} />;
}
