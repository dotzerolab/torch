// The line a notification says: one sentence per kind, written in the catalogs with {actor}, {identifier}, {title} and
// {state} in place. The server sends ids and names, never text; what the viewer may not see arrives as null and reads as a
// plain "an issue" or "a handoff".
import type { Locale } from '@torch/shared/i18n';
import { t } from '@torch/shared/i18n';
import type { NotificationDto } from './types.ts';

const KINDS = new Set([
  'handoff_received',
  'handoff_done',
  'handoff_nudged',
  'mention',
  'assigned',
  'subscribed_comment',
  'subscribed_state',
]);

export function notificationSentence(locale: Locale, notification: NotificationDto): string {
  const vars = {
    actor: notification.actor?.name ?? t(locale, 'handoff.someone'),
    identifier: notification.issue?.identifier ?? t(locale, 'notification.issue.hidden'),
    title: notification.handoff?.title ?? t(locale, 'notification.handoff.hidden'),
    state: notification.state?.name ?? '',
  };
  if (notification.kind === 'subscribed_state' && notification.state === null) {
    return t(locale, 'notification.kind.subscribed_state_plain', vars);
  }
  return t(
    locale,
    KINDS.has(notification.kind)
      ? `notification.kind.${notification.kind}`
      : 'notification.kind.unknown',
    vars,
  );
}
