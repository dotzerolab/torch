// Outgoing mail behind one small interface: SMTP in production and dev (Mailpit), memory in unit tests.
import nodemailer from 'nodemailer';
import { singleLine } from './escape.ts';

export type MailMessage = { to: string; subject: string; text: string; html: string };
export type Mailer = { send(message: MailMessage): Promise<void> };

type MailTransport = {
  sendMail(options: {
    from: { name: string; address: string };
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<unknown>;
};

/**
 * A mailer over a transport. The from-name and the subject are cut to one line here, at the last step before the header is
 * written, whoever built them: a line break in a name or a title must never start another header.
 */
export function createTransportMailer(
  transport: MailTransport,
  from: { name: string; address: string },
): Mailer {
  const sender = { name: singleLine(from.name), address: from.address };
  return {
    async send(message) {
      await transport.sendMail({
        from: sender,
        to: message.to,
        subject: singleLine(message.subject),
        text: message.text,
        html: message.html,
      });
    },
  };
}

/**
 * How long the SMTP connection may stay silent, in milliseconds. These stay well under the 5 minute lease the email
 * dispatcher takes on a row before it sends (`LEASE_MINUTES` in `email/outbox.ts`): nodemailer's own default of ten
 * minutes for a silent socket would let a hung session outlive the lease, and a second dispatcher would then send the
 * same mail while the first send is still open.
 */
export const SMTP_TIMEOUTS = {
  connectionTimeout: 30_000,
  greetingTimeout: 30_000,
  socketTimeout: 60_000,
} as const;

/** SMTP through nodemailer; `smtpUrl` is `smtp://host:port` (credentials and `smtps://` work too). */
export function createSmtpMailer(smtpUrl: string, from: { name: string; address: string }): Mailer {
  return createTransportMailer(
    nodemailer.createTransport({ url: smtpUrl, ...SMTP_TIMEOUTS }),
    from,
  );
}

/** Test double: keeps every message it was asked to send. */
export function createMemoryMailer(): Mailer & { sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return {
    sent,
    async send(message) {
      sent.push(message);
    },
  };
}
