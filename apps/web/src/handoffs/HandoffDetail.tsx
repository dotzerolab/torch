// One handoff, opened from the Inbox (`/inbox/handoffs/:id`). A recipient opening it takes it once (that marks it opened and
// reads its "received" notification) and then moves their own status; the sender sees where everybody stands, can nudge,
// close for one person, cancel, or undo inside the 60 seconds. The body is Markdown, never HTML. Every action here asks the
// server and waits: nothing is queued for later, so offline the buttons are off.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { formatMoment } from '../comments/format.ts';
import { MarkdownContent } from '../comments/MarkdownContent.tsx';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import {
  cancelHandoff,
  closeFor,
  fetchHandoff,
  fetchNotifications,
  fetchThread,
  markRead,
  nudgeHandoff,
  setStatus,
  takeHandoff,
  undoSend,
} from '../inbox/api.ts';
import { handoffErrorMessage, minutesToWait } from '../inbox/errors.ts';
import { formatBytes } from '../inbox/format.ts';
import { refreshInbox } from '../inbox/refresh.ts';
import type { HandoffDto, RecipientDto } from '../inbox/types.ts';
import { useOnline } from '../inbox/useOnline.ts';
import { usePolled } from '../inbox/usePolled.ts';
import { useShortcut } from '../keys/useShortcut.ts';
import { navigate } from '../navigation.ts';
import { DownloadAllButton } from './DownloadAllButton.tsx';
import { RecipientTable } from './RecipientTable.tsx';
import { type SettableStatus, StatusControl } from './StatusControl.tsx';
import { Thread } from './Thread.tsx';
import './handoffs.css';

type Notice = { tone: 'info' | 'error'; text: string } | null;
type Confirm = { kind: 'cancel' } | { kind: 'close'; recipient: RecipientDto } | null;

/** Reads the "received" notification of a handoff the person just opened, so it stops counting as unread. */
async function readReceivedNotification(workspaceId: string, handoffId: string) {
  try {
    const unread = await fetchNotifications(workspaceId, { unreadOnly: true });
    const ids = unread
      .filter((n) => n.kind === 'handoff_received' && n.handoff?.id === handoffId)
      .map((n) => n.id);
    if (ids.length > 0) await markRead(workspaceId, ids);
  } catch {
    // The notification stays unread, which is the truth; the Inbox list is told either way.
  }
  refreshInbox();
}

export function HandoffDetail({
  workspaceId,
  memberId,
  handoffId,
}: {
  workspaceId: string;
  memberId: string;
  handoffId: string;
}) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const online = useOnline();

  // The first read of this handoff is the take; every later one is a plain read.
  const takenFor = useRef<string | null>(null);
  const load = useCallback(async (): Promise<HandoffDto> => {
    if (takenFor.current === handoffId) return fetchHandoff(workspaceId, handoffId);
    takenFor.current = handoffId;
    try {
      const handoff = await takeHandoff(workspaceId, handoffId);
      if (handoff.recipients.some((r) => r.member.id === memberId)) {
        void readReceivedNotification(workspaceId, handoffId);
      }
      return handoff;
    } catch (failure) {
      takenFor.current = null;
      throw failure;
    }
  }, [workspaceId, handoffId, memberId]);
  const { data, error, refresh } = usePolled(`handoff:${workspaceId}:${handoffId}`, load);

  const thread = usePolled(
    `thread:${workspaceId}:${handoffId}`,
    useCallback(() => fetchThread(workspaceId, handoffId), [workspaceId, handoffId]),
  ).data;

  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);

  // The undo window: a second-by-second countdown from `releaseAt`, and a read of the handoff when it ends.
  const [now, setNow] = useState(() => Date.now());
  const unreleased = data !== undefined && data.releasedAt === null && data.canceledAt === null;
  const releaseAt = data ? Date.parse(data.releaseAt) : 0;
  const overdue = unreleased && now >= releaseAt;
  const ticks = useRef(0);
  useEffect(() => {
    if (!unreleased) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      ticks.current += 1;
      // At the end of the window, and every few seconds after it until the release shows.
      if (Date.now() >= releaseAt && ticks.current % 3 === 0) void refresh();
    }, 1000);
    return () => clearInterval(timer);
  }, [unreleased, releaseAt, refresh]);
  const wasOverdue = useRef(false);
  useEffect(() => {
    if (overdue && !wasOverdue.current) void refresh();
    wasOverdue.current = overdue;
  }, [overdue, refresh]);

  const dialogOpen = confirm !== null;
  useShortcut(
    { id: 'inbox.back', keys: 'escape', labelKey: 'shortcuts.inbox.back', scope: 'inbox' },
    () => navigate('/inbox'),
    { enabled: !dialogOpen },
  );

  const fail = (failure: unknown) =>
    setNotice({ tone: 'error', text: handoffErrorMessage(locale, failure) });
  const act = async (name: string, run: () => Promise<void>) => {
    setNotice(null);
    setBusy(name);
    try {
      await run();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(null);
    }
  };

  const back = (
    <Button size="sm" variant="ghost" onClick={() => navigate('/inbox')}>
      {t('handoff.back')}
    </Button>
  );

  if (!data) {
    return (
      <section className="handoff-detail" aria-label={t('inbox.title')}>
        <div className="handoff-detail__bar">{back}</div>
        {error ? (
          <p className="inbox__note inbox__note--error" role="alert">
            {handoffErrorMessage(locale, error)}
          </p>
        ) : (
          <p className="inbox__note" aria-busy="true">
            {t('common.loading')}
          </p>
        )}
      </section>
    );
  }

  const closing = confirm?.kind === 'close' ? confirm : null;
  const isSender = data.sender.id === memberId;
  const mine = data.recipients.find((r) => r.member.id === memberId);
  const released = data.releasedAt !== null;
  const canceled = data.canceledAt !== null;
  const secondsLeft = Math.ceil((releaseAt - now) / 1000);
  const others = data.recipients.filter((r) => r.member.id !== memberId);

  const setMine = (status: SettableStatus) =>
    act('status', async () => {
      await setStatus(workspaceId, handoffId, status);
      setNotice({
        tone: 'info',
        text:
          mine?.status === 'done' && status === 'working'
            ? t('handoff.done.reopened')
            : t('handoff.done.status', { status: t(`handoff.status.${status}`) }),
      });
      refreshInbox();
      await refresh();
    });

  const nudge = (recipient: RecipientDto) =>
    act(`nudge:${recipient.member.id}`, async () => {
      try {
        await nudgeHandoff(workspaceId, handoffId, recipient.member.id);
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

  const confirmed = async () => {
    const pending = confirm;
    if (!pending) return;
    await act(pending.kind, async () => {
      if (pending.kind === 'cancel') {
        await cancelHandoff(workspaceId, handoffId);
        setConfirm(null);
        refreshInbox();
        navigate('/inbox');
        return;
      }
      await closeFor(workspaceId, handoffId, [pending.recipient.member.id]);
      setConfirm(null);
      setNotice({
        tone: 'info',
        text: t('handoff.done.closed', { name: pending.recipient.member.name }),
      });
      await refresh();
    });
    setConfirm(null);
  };

  const undo = () =>
    act('undo', async () => {
      await undoSend(workspaceId, handoffId);
      refreshInbox();
      navigate('/inbox');
    });

  return (
    <section className="handoff-detail" aria-label={data.title}>
      <div className="handoff-detail__bar">{back}</div>
      <header className="handoff-detail__header">
        <h2 className="handoff-detail__title">{data.title}</h2>
        <p className="handoff-detail__meta">
          <span>{t('handoff.from')}</span> <strong>{data.sender.name}</strong>
          <time dateTime={data.createdAt}>
            {' '}
            {formatMoment(locale, data.releasedAt ?? data.createdAt)}
          </time>
          {data.project ? (
            <>
              {' · '}
              <span>{t('handoff.project')}</span> <span>{data.project}</span>
            </>
          ) : null}
        </p>
        {data.issue ? (
          <p className="handoff-detail__meta">
            <span>{t('handoff.issue')}</span>{' '}
            <a
              href={`/issues/${encodeURIComponent(data.issue.identifier)}`}
              onClick={(event) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
                event.preventDefault();
                navigate(`/issues/${encodeURIComponent(data.issue?.identifier ?? '')}`);
              }}
            >
              {data.issue.identifier} {data.issue.title}
            </a>
          </p>
        ) : null}
      </header>

      {error ? (
        <p className="inbox__note inbox__note--error" role="alert">
          {t('inbox.error')}
        </p>
      ) : null}
      {!online ? (
        <p className="inbox__note" role="note">
          {t('handoff.offline')}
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
      {canceled ? <p className="inbox__note">{t('handoff.canceled')}</p> : null}

      <div className="handoff-detail__actions">
        {mine?.status && !canceled ? (
          <StatusControl
            status={mine.status}
            disabled={!online}
            busy={busy === 'status'}
            onSet={(status) => void setMine(status)}
          />
        ) : null}
        {!isSender && mine && released && !canceled ? (
          <Button
            size="sm"
            onClick={() => navigate(`/inbox/new?replyTo=${encodeURIComponent(handoffId)}`)}
          >
            {t('handoff.reply')}
          </Button>
        ) : null}
        {isSender && !canceled ? (
          <>
            {unreleased && secondsLeft > 0 ? (
              <Button
                size="sm"
                disabled={!online}
                loading={busy === 'undo'}
                onClick={() => void undo()}
              >
                {t('handoff.undo', { seconds: String(secondsLeft) })}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="danger"
              disabled={!online}
              onClick={() => setConfirm({ kind: 'cancel' })}
            >
              {t('handoff.cancel')}
            </Button>
          </>
        ) : null}
      </div>

      {data.message ? (
        <section className="handoff-detail__section" aria-label={t('handoff.message')}>
          <h3 className="handoff-detail__heading">{t('handoff.message')}</h3>
          <p className="handoff-detail__message">{data.message}</p>
        </section>
      ) : null}

      <section
        className="handoff-detail__section handoff-detail__body"
        aria-label={t('handoff.body')}
      >
        <MarkdownContent source={data.body} />
      </section>

      {data.attachments.length > 0 ? (
        <section className="handoff-detail__section" aria-label={t('handoff.files')}>
          <h3 className="handoff-detail__heading">{t('handoff.files')}</h3>
          <ul className="handoff-files">
            {data.attachments.map((file) => (
              <li key={file.id}>
                <span className="handoff-files__path">{file.path}</span>{' '}
                <span className="handoff-files__size">{formatBytes(locale, file.size)}</span>
              </li>
            ))}
          </ul>
          {released && !canceled ? (
            <DownloadAllButton
              workspaceId={workspaceId}
              handoffId={handoffId}
              number={data.number}
              disabled={!online}
              onDownloaded={() => {
                refreshInbox();
                void refresh();
              }}
            />
          ) : null}
        </section>
      ) : null}

      {isSender ? (
        <section className="handoff-detail__section" aria-label={t('handoff.recipients')}>
          <h3 className="handoff-detail__heading">{t('handoff.recipients')}</h3>
          <RecipientTable
            recipients={data.recipients}
            canAct={released && !canceled}
            offline={!online}
            busyId={busy?.startsWith('nudge:') ? busy.slice('nudge:'.length) : null}
            onNudge={(recipient) => void nudge(recipient)}
            onClose={(recipient) => setConfirm({ kind: 'close', recipient })}
          />
        </section>
      ) : others.length > 0 ? (
        <section className="handoff-detail__section" aria-label={t('handoff.alsoSentTo')}>
          <h3 className="handoff-detail__heading">{t('handoff.alsoSentTo')}</h3>
          <ul className="handoff-files">
            {others.map((r) => (
              <li key={r.member.id}>{r.member.name}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <Thread items={thread ?? []} currentId={handoffId} />

      <Dialog
        open={confirm !== null}
        onOpenChange={(next) => !next && busy === null && setConfirm(null)}
        title={
          closing
            ? t('handoff.closeFor.title', { name: closing.recipient.member.name })
            : t('handoff.cancel.title')
        }
        description={
          confirm?.kind === 'close'
            ? t('handoff.closeFor.description')
            : t('handoff.cancel.description')
        }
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
