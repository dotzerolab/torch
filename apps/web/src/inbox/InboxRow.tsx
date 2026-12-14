// One line of the Inbox: who, what, how it stands and when. The main button opens it; a notification also has a button
// that archives it. The row is selected by the keys (`data-selected`), and the button of the selected row takes focus.
import { Archive } from 'lucide-react';
import type { Ref } from 'react';
import { formatMoment } from '../comments/format.ts';
import { Badge, type BadgeTone } from '../design/components/Badge.tsx';
import { IconButton } from '../design/components/IconButton.tsx';
import { cx } from '../design/cx.ts';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { formatRelative } from './format.ts';
import { ownStatus } from './merge.ts';
import { notificationSentence } from './sentence.ts';
import type { InboxItem } from './types.ts';

const TONE = {
  new: 'accent',
  downloaded: 'neutral',
  working: 'warning',
  done: 'success',
} as const satisfies Record<string, BadgeTone>;

export function InboxRow({
  item,
  memberId,
  selected,
  offline,
  buttonRef,
  onSelect,
  onOpen,
  onArchive,
}: {
  item: InboxItem;
  memberId: string;
  selected: boolean;
  offline: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  onSelect: () => void;
  onOpen: () => void;
  onArchive: () => void;
}) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const mine = item.kind === 'handoff' ? ownStatus(item.handoff, memberId) : null;
  const unread = item.kind === 'handoff' ? mine === 'new' : item.notification.readAt === null;
  const nudges =
    item.kind === 'handoff'
      ? (item.handoff.recipients.find((r) => r.member.id === memberId)?.nudgeCount ?? 0)
      : 0;
  const text =
    item.kind === 'handoff' ? item.handoff.title : notificationSentence(locale, item.notification);
  return (
    <li
      className={cx('inbox-row', selected && 'inbox-row--selected', unread && 'inbox-row--unread')}
      data-testid="inbox-row"
      data-key={item.key}
      data-selected={selected ? 'true' : 'false'}
    >
      <button
        ref={buttonRef}
        type="button"
        className="inbox-row__main"
        aria-current={selected ? 'true' : undefined}
        onFocus={onSelect}
        onClick={onOpen}
      >
        <span className="inbox-row__dot" aria-hidden="true" />
        {unread ? <span className="visually-hidden">{t('inbox.row.unread')}</span> : null}
        {item.kind === 'handoff' ? (
          <span className="inbox-row__who">{item.handoff.sender.name}</span>
        ) : null}
        <span className="inbox-row__text">{text}</span>
        {mine ? <Badge tone={TONE[mine]}>{t(`handoff.status.${mine}`)}</Badge> : null}
        {nudges > 0 ? (
          <span className="inbox-row__nudges">{tn('inbox.row.nudged', nudges)}</span>
        ) : null}
        <time
          className="inbox-row__time"
          dateTime={item.createdAt}
          title={formatMoment(locale, item.createdAt)}
        >
          {formatRelative(locale, item.createdAt)}
        </time>
      </button>
      {item.kind === 'notification' ? (
        <IconButton
          size="sm"
          label={t('inbox.row.archive')}
          icon={<Archive size={14} aria-hidden="true" />}
          disabled={offline}
          onClick={onArchive}
        />
      ) : null}
    </li>
  );
}
