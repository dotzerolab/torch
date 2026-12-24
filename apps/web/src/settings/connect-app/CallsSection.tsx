import type { McpCallDto } from '@torch/shared/mcp-access';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, type BadgeTone } from '../../design/components/Badge.tsx';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { adminFailureMessage } from '../../errors.ts';
import { fetchMcpCalls } from './api.ts';
import { useDateTimeFormat } from './format.ts';

const OUTCOME_TONE: Record<McpCallDto['outcome'], BadgeTone> = {
  ok: 'success',
  tool_error: 'warning',
  refused: 'danger',
  rate_limited: 'warning',
  error: 'danger',
};

type Loaded = { items: McpCallDto[]; nextCursor: string | null };

/**
 * The call history of one member, newest first, a page at a time with the cursor the server hands out. Each row is the
 * time, the app, the tool, how it went and how long it took: the server keeps nothing more, so there is nothing more
 * to show. `memberId` is another member's (owners and admins), absent for the signed-in person's own.
 */
export function CallsSection({
  workspaceId,
  memberId,
}: {
  workspaceId: string;
  memberId?: string | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const time = useDateTimeFormat();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A page that arrives after the member changed, or after the screen closed, is of no interest to anybody.
  const generation = useRef(0);

  const load = useCallback(
    async (cursor?: string) => {
      const mine = ++generation.current;
      setBusy(true);
      setError(null);
      try {
        const page = await fetchMcpCalls(workspaceId, {
          ...(memberId ? { member: memberId } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (mine !== generation.current) return;
        setLoaded((previous) => ({
          items: cursor && previous ? [...previous.items, ...page.items] : page.items,
          nextCursor: page.nextCursor,
        }));
      } catch (failure) {
        if (mine === generation.current) setError(adminFailureMessage(locale, failure));
      } finally {
        if (mine === generation.current) setBusy(false);
      }
    },
    [workspaceId, memberId, locale],
  );

  useEffect(() => {
    setLoaded(null);
    void load();
    return () => {
      generation.current += 1;
    };
  }, [load]);

  return (
    <section className="settings-section" aria-labelledby="calls-title" data-testid="calls">
      <h3 className="settings-section__title" id="calls-title">
        {t('connectApp.calls.title')}
      </h3>
      <p className="settings-note">{t('connectApp.calls.intro')}</p>

      {error ? (
        <div className="form__row">
          <p className="form__error" role="alert">
            {error}
          </p>
          <div>
            <Button size="sm" onClick={() => void load(loaded?.nextCursor ?? undefined)}>
              {t('connectApp.calls.retry')}
            </Button>
          </div>
        </div>
      ) : null}
      {!loaded && !error ? (
        <p className="settings-note" aria-busy="true">
          {t('settings.loading')}
        </p>
      ) : null}
      {loaded && loaded.items.length === 0 ? (
        <p className="settings-note">{t('connectApp.calls.none')}</p>
      ) : null}
      {loaded && loaded.items.length > 0 ? (
        <ul className="access-list">
          {loaded.items.map((row) => (
            <li key={row.id} className="access-row">
              <div className="access-row__main">
                <span className="access-row__name">{row.clientName}</span>
                <span className="access-row__mono">{row.tool}</span>
                <Badge tone={OUTCOME_TONE[row.outcome]}>
                  {t(`connectApp.outcome.${row.outcome}`)}
                </Badge>
              </div>
              <div className="access-row__meta">
                <span>{time(row.createdAt)}</span>
                <span>{t('connectApp.calls.duration', { ms: String(row.durationMs) })}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {loaded?.nextCursor ? (
        <div>
          <Button loading={busy} onClick={() => void load(loaded.nextCursor ?? undefined)}>
            {t('connectApp.calls.more')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
