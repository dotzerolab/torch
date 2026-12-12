import nodemailer from 'nodemailer';
import { describe, expect, it, vi } from 'vitest';
import { LEASE_MINUTES } from '../email/outbox.ts';
import {
  createMemoryMailer,
  createSmtpMailer,
  createTransportMailer,
  SMTP_TIMEOUTS,
} from './mailer.ts';

describe('memory mailer', () => {
  it('records messages', async () => {
    const mailer = createMemoryMailer();
    const message = { to: 'a@example.test', subject: 's', text: 't', html: '<p>t</p>' };

    await mailer.send(message);
    await mailer.send({ ...message, to: 'b@example.test' });

    expect(mailer.sent.map((m) => m.to)).toEqual(['a@example.test', 'b@example.test']);
    expect(mailer.sent[0]).toEqual(message);
  });
});

describe('mailer headers', () => {
  // The JSON transport builds the message the way SMTP would and hands it back instead of sending it.
  async function sendThroughJson(from: { name: string; address: string }, subject: string) {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const sent: { message: string }[] = [];
    const mailer = createTransportMailer(
      {
        async sendMail(options) {
          const info = (await transport.sendMail(options)) as unknown as { message: string };
          sent.push(info);
          return info;
        },
      },
      from,
    );
    await mailer.send({ to: 'a@example.test', subject, text: 't', html: '<p>t</p>' });
    return JSON.parse(sent[0]?.message ?? '{}') as {
      from: { name: string; address: string };
      subject: string;
      bcc?: unknown;
      cc?: unknown;
    };
  }

  it('the from-name and the subject never hold a line break, whatever they were given', async () => {
    const out = await sendThroughJson(
      { name: 'Acme\r\nBcc: x@example.test', address: 'no-reply@acme.example' },
      'Hello\r\nBcc: y@example.test',
    );
    expect(out.from.name).toBe('Acme Bcc: x@example.test');
    expect(out.subject).toBe('Hello Bcc: y@example.test');
    expect(out.bcc).toBeUndefined();
    expect(out.cc).toBeUndefined();
  });
});

describe('SMTP timeouts', () => {
  it('the connection, greeting and socket timeouts reach the transport, with the URL', () => {
    const spy = vi.spyOn(nodemailer, 'createTransport');
    createSmtpMailer('smtp://mail.example.test:25', { name: 'Acme', address: 'a@acme.example' });
    expect(spy).toHaveBeenCalledWith({
      url: 'smtp://mail.example.test:25',
      connectionTimeout: SMTP_TIMEOUTS.connectionTimeout,
      greetingTimeout: SMTP_TIMEOUTS.greetingTimeout,
      socketTimeout: SMTP_TIMEOUTS.socketTimeout,
    });
    spy.mockRestore();
  });

  it('every timeout is well under the lease the dispatcher holds while it sends', () => {
    const leaseMs = LEASE_MINUTES * 60_000;
    for (const value of Object.values(SMTP_TIMEOUTS))
      expect(value).toBeLessThanOrEqual(leaseMs / 4);
  });
});

const smtpUrl = process.env.SMTP_URL;
const mailpitApi = process.env.MAILPIT_API_URL;

// Integration: needs Mailpit from the dev compose. Skipped, loudly, when MAILPIT_API_URL is not set.
if (!mailpitApi || !smtpUrl) {
  console.warn(
    '[mailer.test] SKIPPED the SMTP integration test: SMTP_URL or MAILPIT_API_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait mail` and set both (see .env.example).',
  );
}

describe.skipIf(!mailpitApi || !smtpUrl)('SMTP mailer (Mailpit)', () => {
  it('SMTP mailer delivers to Mailpit', async () => {
    const to = `smtp-${crypto.randomUUID()}@example.test`;
    const mailer = createSmtpMailer(smtpUrl as string, {
      name: 'Acme Tasks',
      address: 'no-reply@acme.example',
    });

    await mailer.send({
      to,
      subject: 'Hello Mailpit',
      text: 'plain body',
      html: '<p>html body</p>',
    });

    const res = await fetch(`${mailpitApi}/api/v1/messages`);
    const body = (await res.json()) as {
      messages: {
        Subject: string;
        From: { Name: string; Address: string };
        To: { Address: string }[];
      }[];
    };
    const found = body.messages.find((m) => m.To.some((r) => r.Address === to));
    expect(found?.Subject).toBe('Hello Mailpit');
    expect(found?.From).toEqual({ Name: 'Acme Tasks', Address: 'no-reply@acme.example' });
  });
});
