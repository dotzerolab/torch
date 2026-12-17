// The Inbox: the handoffs sent to me and my notifications in one list, newest first, worked from the keyboard (j and k
// move, Enter opens, e archives, u marks read, Shift+A marks all read; `?` lists them). It shows the last answer while
// offline, with its actions off: a handoff action is never queued.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { HandoffDetail } from '../handoffs/HandoffDetail.tsx';
import { navigate, useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import { archiveNotifications, markRead } from './api.ts';
import { InboxRow } from './InboxRow.tsx';
import { ownStatus } from './merge.ts';
import { refreshInbox } from './refresh.ts';
import type { InboxItem } from './types.ts';
import { useInbox } from './useInbox.ts';
import { useInboxKeys } from './useInboxKeys.ts';
import { useOnline } from './useOnline.ts';
import './inbox.css';

type Filter = 'all' | 'handoffs' | 'notifications';
const FILTERS: Filter[] = ['all', 'handoffs', 'notifications'];

/** Where an item leads: a handoff opens in the Inbox, a notification at the issue or the handoff it is about. */
export function itemTarget(item: InboxItem): string | null {
  if (item.kind === 'handoff') return `/inbox/handoffs/${encodeURIComponent(item.id)}`;
  const { issue, handoff } = item.notification;
  if (issue) return `/issues/${encodeURIComponent(issue.identifier)}`;
  if (handoff) return `/inbox/handoffs/${encodeURIComponent(handoff.id)}`;
  return null;
}

export function InboxScreen() {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { workspace } = useShell();
  const online = useOnline();
  const route = parseRoute(useLocation().pathname);
  // One handoff of the Inbox is open: it takes the place of the list, which stays mounted underneath so its data, its
  // filter and its selection are what the person finds again on the way back.
  const openId = route.name === 'handoff' ? route.id : null;
  const [filter, setFilter] = useState<Filter>('all');
  const [showClosed, setShowClosed] = useState(false);
  const { items, loading, error, refresh } = useInbox(workspace.id, {
    memberId: workspace.memberId,
    includeClosed: showClosed,
  });

  // What an action took out of the list: hidden at once, until the next read shows it gone (or the server refused).
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const visible = useMemo(
    () =>
      items.filter(
        (item) =>
          !gone.has(item.key) &&
          (filter === 'all' || (filter === 'handoffs') === (item.kind === 'handoff')),
      ),
    [items, gone, filter],
  );
  const unread = useMemo(
    () =>
      items.filter(
        (item) =>
          !gone.has(item.key) &&
          (item.kind === 'handoff'
            ? ownStatus(item.handoff, workspace.memberId) === 'new'
            : item.notification.readAt === null),
      ).length,
    [items, gone, workspace.memberId],
  );

  // The selection is an id, so a refresh that adds or removes rows keeps it; when its row is gone the same place in the
  // list is selected, which is the next item.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const lastIndex = useRef(0);
  const found = visible.findIndex((item) => item.key === selectedKey);
  const current =
    visible.length === 0
      ? -1
      : found >= 0
        ? found
        : Math.min(lastIndex.current, visible.length - 1);
  const selected = current >= 0 ? visible[current] : undefined;
  useEffect(() => {
    if (current >= 0) lastIndex.current = current;
    if (selected && selected.key !== selectedKey) setSelectedKey(selected.key);
  }, [current, selected, selectedKey]);

  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const focusWanted = useRef(false);
  const wasOpen = useRef(false);
  useEffect(() => {
    // Back from a handoff: the row that was opened takes focus again.
    if (wasOpen.current && openId === null) focusWanted.current = true;
    wasOpen.current = openId !== null;
  }, [openId]);
  useEffect(() => {
    if (focusWanted.current && selected) {
      focusWanted.current = false;
      buttons.current.get(selected.key)?.focus();
    }
  });

  const [announcement, setAnnouncement] = useState('');
  const [confirmingAll, setConfirmingAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const fail = useCallback(
    (failure: unknown) => setAnnouncement(mutationErrorMessage(locale, failure)),
    [locale],
  );

  const step = (by: 1 | -1) => {
    if (visible.length === 0) return;
    const target = visible[(Math.max(current, 0) + by + visible.length) % visible.length];
    if (!target) return;
    focusWanted.current = true;
    setSelectedKey(target.key);
  };

  const open = useCallback(
    (item: InboxItem) => {
      const target = itemTarget(item);
      if (item.kind === 'notification' && item.notification.readAt === null && online) {
        // Opening a notification reads it; a failed read leaves it unread, which is the truth.
        markRead(workspace.id, [item.id]).then(refreshInbox, () => {});
      }
      if (target) navigate(target);
    },
    [online, workspace.id],
  );

  const archive = useCallback(
    async (item: InboxItem) => {
      if (item.kind !== 'notification') {
        open(item);
        return;
      }
      if (!online) return;
      setAnnouncement('');
      focusWanted.current = true;
      setGone((previous) => new Set(previous).add(item.key));
      try {
        await archiveNotifications(workspace.id, [item.id]);
        setAnnouncement(t('inbox.done.archived'));
        refreshInbox();
      } catch (failure) {
        setGone((previous) => {
          const remaining = new Set(previous);
          remaining.delete(item.key);
          return remaining;
        });
        fail(failure);
      }
    },
    [online, open, workspace.id, t, fail],
  );

  const read = async (item: InboxItem | undefined) => {
    if (!online || item?.kind !== 'notification') return;
    if (item.notification.readAt !== null) {
      setAnnouncement(t('inbox.done.noop'));
      return;
    }
    try {
      await markRead(workspace.id, [item.id]);
      setAnnouncement(t('inbox.done.read'));
      refreshInbox();
    } catch (failure) {
      fail(failure);
    }
  };

  const readAll = async () => {
    setBusy(true);
    try {
      await markRead(workspace.id, 'all');
      setAnnouncement(t('inbox.done.readAll'));
      setConfirmingAll(false);
      refreshInbox();
    } catch (failure) {
      setConfirmingAll(false);
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  useInboxKeys(
    {
      next: () => step(1),
      prev: () => step(-1),
      open: () => selected && open(selected),
      archive: () => selected && void archive(selected),
      read: () => void read(selected),
      readAll: () => online && setConfirmingAll(true),
    },
    !confirmingAll && openId === null,
  );

  const hasAny = items.length > 0;
  if (openId !== null) {
    return (
      <HandoffDetail workspaceId={workspace.id} memberId={workspace.memberId} handoffId={openId} />
    );
  }
  return (
    <section className="inbox" aria-label={t('inbox.title')}>
      <header className="inbox__bar">
        <fieldset className="inbox__filters">
          <legend className="visually-hidden">{t('inbox.filter.label')}</legend>
          {FILTERS.map((name) => (
            <Button
              key={name}
              size="sm"
              variant={filter === name ? 'primary' : 'secondary'}
              aria-pressed={filter === name}
              onClick={() => setFilter(name)}
            >
              {t(`inbox.filter.${name}`)}
            </Button>
          ))}
        </fieldset>
        <Button size="sm" variant="primary" onClick={() => navigate('/inbox/new')}>
          {t('handoff.compose.new')}
        </Button>
        <label className="inbox__closed">
          <input
            type="checkbox"
            checked={showClosed}
            onChange={(event) => setShowClosed(event.target.checked)}
          />
          {t('inbox.showClosed')}
        </label>
        <p className="inbox__count" role="status" aria-live="polite">
          {tn('inbox.unread', unread)}
        </p>
        <Button size="sm" disabled={!online || unread <= 0} onClick={() => setConfirmingAll(true)}>
          {t('inbox.markAll')}
        </Button>
        <p
          className="inbox__announcement"
          role="status"
          aria-live="polite"
          data-testid="inbox-announcement"
        >
          {announcement}
        </p>
      </header>
      {!online ? (
        <p className="inbox__note" role="note">
          {t('inbox.offline')}
        </p>
      ) : null}
      {error ? (
        <p className="inbox__note inbox__note--error" role="alert">
          {hasAny ? t('inbox.error') : t('inbox.error.first')}{' '}
          <Button size="sm" variant="ghost" onClick={() => void refresh()}>
            {t('inbox.retry')}
          </Button>
        </p>
      ) : null}
      {loading ? (
        <p className="inbox__note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : visible.length === 0 ? (
        error && !hasAny ? null : (
          <EmptyState
            title={hasAny ? t('inbox.empty.filtered') : t('inbox.empty.title')}
            description={hasAny ? undefined : t('inbox.empty.description')}
            action={<p className="inbox__keys">{t('inbox.empty.keys')}</p>}
          />
        )
      ) : (
        <ul className="inbox__list" aria-label={t('inbox.list')}>
          {visible.map((item) => (
            <InboxRow
              key={item.key}
              item={item}
              memberId={workspace.memberId}
              selected={item.key === selected?.key}
              offline={!online}
              buttonRef={(element) => {
                if (element) buttons.current.set(item.key, element);
                else buttons.current.delete(item.key);
              }}
              onSelect={() => setSelectedKey(item.key)}
              onOpen={() => open(item)}
              onArchive={() => void archive(item)}
            />
          ))}
        </ul>
      )}
      <Dialog
        open={confirmingAll}
        onOpenChange={(next) => !busy && setConfirmingAll(next)}
        title={t('inbox.markAll.title')}
        description={t('inbox.markAll.description')}
      >
        <div className="inbox__dialog-buttons">
          <Button onClick={() => setConfirmingAll(false)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void readAll()}>
            {t('inbox.markAll')}
          </Button>
        </div>
      </Dialog>
    </section>
  );
}
