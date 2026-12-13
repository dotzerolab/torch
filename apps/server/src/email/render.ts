// What a notification email says, in the language of the person it goes to. A mail is a pointer: it names who did what and
// where to look, and carries NOTHING private beyond that. The input has no field for a handoff body, a file name or a
// comment text, so none of them can reach a subject, a text part or an HTML part, whatever a caller holds. Every value a
// person typed is cut to one line before it is used (a line break would end a header), and escaped in the HTML part.
// The link is built from the configured public URL (`notificationLink`), never from a request.
import type { Brand } from '@torch/shared/brand';
import { type Locale, t } from '@torch/shared/i18n';
import { escapeHtml, singleLine } from '../mail/escape.ts';
import type { MailMessage } from '../mail/mailer.ts';
import type { NotificationKind } from '../notifications/kinds.ts';

/** The subject line shows at most this much of a title; the body shows all of it (a title is at most 200 characters). */
const SUBJECT_TITLE_CHARS = 100;

const TEXTS: Record<NotificationKind, { subject: string; intro: string }> = {
  handoff_received: { subject: 'email.handoff.subject', intro: 'email.handoff.intro' },
  handoff_done: { subject: 'email.handoff.done.subject', intro: 'email.handoff.done.intro' },
  handoff_nudged: { subject: 'email.nudge.subject', intro: 'email.nudge.intro' },
  mention: { subject: 'email.mention.subject', intro: 'email.mention.intro' },
  assigned: { subject: 'email.assigned.subject', intro: 'email.assigned.intro' },
  subscribed_comment: {
    subject: 'email.subscribed.comment.subject',
    intro: 'email.subscribed.comment.intro',
  },
  subscribed_state: {
    subject: 'email.subscribed.state.subject',
    intro: 'email.subscribed.state.intro',
  },
};

export type NotificationEmailInput = {
  brand: Brand;
  locale: Locale;
  kind: NotificationKind;
  /** Who did it; null for a change made by nobody (or a person the reader may not name). */
  actorName: string | null;
  /** The title of the handoff or the issue. */
  title: string | null;
  /** The sender's one-line message of a handoff. Never a body, never a comment. */
  message: string | null;
  /** The identifier of the issue (`ENG-12`); null for a handoff. */
  identifier: string | null;
  /** From `notificationLink`. Must be an http(s) address. */
  link: string;
};

const clip = (value: string, max: number) => {
  const chars = Array.from(value);
  return chars.length <= max
    ? value
    : `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`;
};

/** Where the mail points: the Inbox for a handoff, the issue for the rest. Built from the configured URL only. */
export function notificationLink(
  appUrl: string,
  target: { kind: NotificationKind; identifier?: string | null },
): string {
  const base = appUrl.replace(/\/+$/, '');
  if (target.kind.startsWith('handoff') || !target.identifier) return `${base}/inbox`;
  return `${base}/issues/${encodeURIComponent(target.identifier)}`;
}

function assertHttpLink(link: string): void {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new Error('the link of a notification email must be an absolute http(s) address');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('the link of a notification email must be an absolute http(s) address');
  }
}

export function renderNotificationEmail(input: NotificationEmailInput): Omit<MailMessage, 'to'> {
  const { brand, locale, kind, link } = input;
  assertHttpLink(link);
  const texts = TEXTS[kind];

  const title = singleLine(input.title ?? '');
  const vars = {
    brand: singleLine(brand.productName),
    actor: input.actorName ? singleLine(input.actorName) : t(locale, 'email.notification.someone'),
    identifier: singleLine(input.identifier ?? ''),
    title,
  };
  const subject = t(locale, texts.subject, { ...vars, title: clip(title, SUBJECT_TITLE_CHARS) });
  const intro = t(locale, texts.intro, vars);
  const button = t(locale, 'email.notification.button', vars);
  const footer = t(locale, 'email.notification.footer', vars);
  const note = singleLine(input.message ?? '');
  const message = note ? t(locale, 'email.notification.message', { ...vars, message: note }) : '';

  const text = [
    intro,
    ...(message ? ['', message] : []),
    '',
    `${button}: ${link}`,
    '',
    footer,
  ].join('\n');

  const accent = /^#[0-9a-fA-F]{3,6}$/.test(brand.accentColor) ? brand.accentColor : '#000000';
  const html = [
    '<!doctype html>',
    `<html lang="${locale}"><body style="font-family:sans-serif;color:#111;">`,
    `<p>${escapeHtml(intro)}</p>`,
    ...(message ? [`<p>${escapeHtml(message)}</p>`] : []),
    `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:${accent};color:#fff;text-decoration:none;border-radius:6px;">${escapeHtml(button)}</a></p>`,
    `<p style="color:#555;">${escapeHtml(footer)}</p>`,
    '</body></html>',
  ].join('\n');

  return { subject, text, html };
}
