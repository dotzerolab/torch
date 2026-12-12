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

/** SMTP through nodemailer; `smtpUrl` is `smtp://host:port` (credentials and `smtps://` work too). */
export function createSmtpMailer(smtpUrl: string, from: { name: string; address: string }): Mailer {
  return createTransportMailer(nodemailer.createTransport(smtpUrl), from);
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
