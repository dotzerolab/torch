// Sent (`/inbox/sent`): what I sent, newest first, with where each recipient stands. A handoff still inside its 60-second
// window says so and counts down to the end of the undo; a released one lets the sender nudge a person, close it for
// them or cancel it, right here. Like every handoff action these ask the server and wait: offline they are off.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { cancelHandoff, closeFor, fetchSent, nudgeHandoff, undoSend } from '../inbox/api.ts';
import { handoffErrorMessage, minutesToWait } from '../inbox/errors.ts';
import { formatRelative } from '../inbox/format.ts';
import { refreshInbox } from '../inbox/refresh.ts';
import type { HandoffDto, RecipientDto } from '../inbox/types.ts';
import { useOnline } from '../inbox/useOnline.ts';
import { usePolled } from '../inbox/usePolled.ts';
import { navigate } from '../navigation.ts';
import { useShell } from '../shell/ShellContext.ts';
import { RecipientTable } from './RecipientTable.tsx';
import './handoffs.css';

type Notice = { tone: 'info' | 'error'; text: string } | null;
type Confirm =
  | { kind: 'cancel'; handoff: HandoffDto }
  | { kind: 'close'; handoff: HandoffDto; recipient: RecipientDto };

export function SentScreen() {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { workspace } = useShell();
  const workspaceId = workspace.id;
  const online = useOnline();
  const [showClosed, setShowClosed] = useState(false);
  const { data, error, loading, refresh } = usePolled(
    `sent:${workspaceId}:${showClosed}`,
    useCallback(
      () => fetchSent(workspaceId, { includeClosed: showClosed }),
      [workspaceId, showClosed],
    ),
  );
  const handoffs = data ?? [];

  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);

  // One tick a second while a handoff is still inside its window; at the end of it the list is read again.
  const waiting = handoffs.some((item) => item.releasedAt === null && item.canceledAt === null);
  const [now, setNow] = useState(() => Date.now());
  const ticks = useRef(0);
  useEffect(() => {
    if (!waiting) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
      ticks.current += 1;
      if (ticks.current % 3 === 0) void refresh();
    }, 1000);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  const act = async (name: string, run: () => Promise<void>) => {
    setNotice(null);
    setBusy(name);
    try {
      await run();
    } catch (failure) {
      setNotice({ tone: 'error', text: handoffErrorMessage(locale, failure) });
    } finally {
      setBusy(null);
    }
  };

  const nudge = (item: HandoffDto, recipient: RecipientDto) =>
    act(`nudge:${item.id}:${recipient.member.id}`, async () => {
      try {
        await nudgeHandoff(workspaceId, item.id, recipient.member.id);
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'nudge_too_soon') {
          const wait = failure.retryAfterSeconds;
          setNotice({
            tone: 'error',
            text:
              wait === undefined
                ? t('handoff.error.nudge_too_soon')
                : tn('handoff.nudge.wait', minutesToWait(wait)),
          });
          return;
        }
        throw failure;
      }
      setNotice({ tone: 'info', text: t('handoff.done.nudged', { name: recipient.member.name }) });
      await refresh();
    });

  const undo = (item: HandoffDto) =>
    act(`undo:${item.id}`, async () => {
      await undoSend(workspaceId, item.id);
      refreshInbox();
      await refresh();
    });

  const confirmed = async () => {
    const pending = confirm;
    if (!pending) return;
    await act(pending.kind, async () => {
      if (pending.kind === 'cancel') {
        await cancelHandoff(workspaceId, pending.handoff.id);
      } else {
        await closeFor(workspaceId, pending.handoff.id, [pending.recipient.member.id]);
        setNotice({
          tone: 'info',
          text: t('handoff.done.closed', { name: pending.recipient.member.name }),
        });
      }
      refreshInbox();
      await refresh();
    });
    setConfirm(null);
  };

  const closing = confirm?.kind === 'close' ? confirm : null;

  return (
    <section className="sent" aria-label={t('nav.sent')}>
      <header className="inbox__bar">
        <h2 className="sent__title">{t('nav.sent')}</h2>
        <label className="inbox__closed">
          <input
            type="checkbox"
            checked={showClosed}
            onChange={(event) => setShowClosed(event.target.checked)}
          />
          {t('inbox.showClosed')}
        </label>
        <Button size="sm" variant="primary" onClick={() => navigate('/inbox/new')}>
          {t('handoff.compose.new')}
        </Button>
      </header>
      {!online ? (
        <p className="inbox__note" role="note">
          {t('handoff.offline')}
        </p>
      ) : null}
      {error ? (
        <p className="inbox__note inbox__note--error" role="alert">
          {t('handoff.sent.error')}{' '}
          <Button size="sm" variant="ghost" onClick={() => void refresh()}>
            {t('inbox.retry')}
          </Button>
        </p>
      ) : null}
      {notice ? (
        <p
          className={notice.tone === 'error' ? 'inbox__note inbox__note--error' : 'inbox__note'}
          role={notice.tone === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      ) : null}
      {loading ? (
        <p className="inbox__note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : handoffs.length === 0 ? (
        error ? null : (
          <EmptyState
            title={t('handoff.sent.empty')}
            description={t('handoff.sent.empty.description')}
          />
        )
      ) : (
        <ul className="sent__list" aria-label={t('handoff.sent.list')}>
          {handoffs.map((item) => {
            const released = item.releasedAt !== null;
            const canceled = item.canceledAt !== null;
            const secondsLeft = Math.max(0, Math.ceil((Date.parse(item.releaseAt) - now) / 1000));
            return (
              <li key={item.id}>
                <article className="sent__item" aria-label={item.title}>
                  <header className="sent__head">
                    <a
                      className="sent__name"
                      href={`/inbox/handoffs/${encodeURIComponent(item.id)}`}
                      onClick={(event) => {
                        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey)
                          return;
                        event.preventDefault();
                        navigate(`/inbox/handoffs/${encodeURIComponent(item.id)}`);
                      }}
                    >
                      {item.title}
                    </a>
                    <span className="report__note">{formatRelative(locale, item.createdAt)}</span>
                    {item.project ? <span className="report__note">{item.project}</span> : null}
                  </header>
                  {!released && !canceled ? (
                    <p className="sent__undo">
                      <span className="report__note">{t('handoff.sent.notDelivered')}</span>
                      {secondsLeft > 0 ? (
                        <Button
                          size="sm"
                          disabled={!online}
                          loading={busy === `undo:${item.id}`}
                          onClick={() => void undo(item)}
                        >
                          {t('handoff.undo', { seconds: String(secondsLeft) })}
                        </Button>
                      ) : null}
                    </p>
                  ) : null}
                  {canceled ? <p className="report__note">{t('handoff.canceled')}</p> : null}
                  <RecipientTable
                    recipients={item.recipients}
                    canAct={released && !canceled}
                    offline={!online}
                    busyId={
                      busy?.startsWith(`nudge:${item.id}:`)
                        ? busy.slice(`nudge:${item.id}:`.length)
                        : null
                    }
                    onNudge={(recipient) => void nudge(item, recipient)}
                    onClose={(recipient) => setConfirm({ kind: 'close', handoff: item, recipient })}
                  />
                  {released && !canceled ? (
                    <div className="sent__actions">
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={!online}
                        onClick={() => setConfirm({ kind: 'cancel', handoff: item })}
                      >
                        {t('handoff.cancel')}
                      </Button>
                    </div>
                  ) : null}
                </article>
              </li>
            );
          })}
        </ul>
      )}
      <Dialog
        open={confirm !== null}
        onOpenChange={(next) => !next && busy === null && setConfirm(null)}
        title={
          closing
            ? t('handoff.closeFor.title', { name: closing.recipient.member.name })
            : t('handoff.cancel.title')
        }
        description={closing ? t('handoff.closeFor.description') : t('handoff.cancel.description')}
      >
        <div className="inbox__dialog-buttons">
          <Button onClick={() => setConfirm(null)} disabled={busy !== null}>
            {closing ? t('common.cancel') : t('handoff.keep')}
          </Button>
          <Button
            variant="danger"
            loading={busy === confirm?.kind}
            onClick={() => void confirmed()}
          >
            {closing ? t('handoff.closeFor.confirm') : t('handoff.cancel')}
          </Button>
        </div>
      </Dialog>
    </section>
  );
}
