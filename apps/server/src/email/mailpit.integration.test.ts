// Delivery through a real SMTP server (Mailpit): the queue, the dispatcher and the SMTP mailer together, on a fixed clock
// for the 60 second window. Skipped, loudly, when MAILPIT_API_URL, SMTP_URL or DATABASE_URL is not set.
import { loadBrand } from '@torch/shared/brand';
import { emailOutbox, handoff, member } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { nudgeHandoff } from '../handoffs/nudge.ts';
import { releaseDue } from '../handoffs/release.ts';
import { undoSend } from '../handoffs/send.ts';
import { at, clock, got, send } from '../handoffs/test-helpers.ts';
import { createSmtpMailer } from '../mail/mailer.ts';
import { consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { dispatchDue } from './dispatch.ts';

const databaseUrl = process.env.DATABASE_URL;
const smtpUrl = process.env.SMTP_URL;
const mailpit = process.env.MAILPIT_API_URL;
const ready = Boolean(databaseUrl && smtpUrl && mailpit);

if (!ready) {
  console.warn(
    '[email/mailpit.integration.test] SKIPPED: DATABASE_URL, SMTP_URL and MAILPIT_API_URL must all be set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set them (see .env.example).',
  );
}

const brand = loadBrand({});
const APP_URL = 'https://app.example.test';

type Summary = { ID: string; Subject: string; From: { Name: string; Address: string } };
type Detail = Summary & {
  Text: string;
  HTML: string;
  Cc: unknown[] | null;
  Bcc: unknown[] | null;
};

async function mailTo(address: string): Promise<Summary[]> {
  const res = await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`);
  return ((await res.json()) as { messages: Summary[] }).messages;
}
async function detail(id: string): Promise<Detail> {
  return (await (await fetch(`${mailpit}/api/v1/message/${id}`)).json()) as Detail;
}
async function headers(id: string): Promise<Record<string, string[]>> {
  return (await (await fetch(`${mailpit}/api/v1/message/${id}/headers`)).json()) as Record<
    string,
    string[]
  >;
}

describe.skipIf(!ready)('notification email through Mailpit', () => {
  const getDb = useSharedDatabase();
  const mailer = () =>
    createSmtpMailer(smtpUrl as string, {
      name: brand.emailSenderName,
      address: brand.emailSenderAddress,
    });

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const release = (w: World, seconds = 61) =>
    releaseDue(w.db.orm, { now: clock(at(seconds)), workspaceId: w.f.workspaceId });
  async function consume(w: World) {
    await consumeWorkspace(w.db.orm, w.f.workspaceId, { log: () => {} });
    // Rows are stamped with the database clock; the test clock is fixed, so a new row is set due at its start.
    await w.db.orm
      .update(emailOutbox)
      .set({ nextAttemptAt: at(61) })
      .where(and(eq(emailOutbox.workspaceId, w.f.workspaceId), eq(emailOutbox.status, 'pending')));
  }
  const dispatch = (w: World, seconds: number) =>
    dispatchDue(w.db.orm, mailer(), {
      brand,
      appUrl: APP_URL,
      now: clock(at(seconds)),
      workspaceId: w.f.workspaceId,
      log: () => {},
    });

  it('a handoff sent, withdrawn at 59 s, produces no mail in Mailpit', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member'], { title: 'Taken back' });
    got(
      await undoSend(w.db.orm, await actorOf(w.db, w.f, 'owner'), sent.id, { now: clock(at(59)) }),
    );
    await release(w);
    await consume(w);
    const result = await dispatch(w, 70);
    expect(result).toEqual({ sent: 0, failed: 0, retried: 0 });
    expect(await mailTo(w.f.members.member.email)).toEqual([]);
  });

  it('a handoff sent and left produces one mail after 60 s with the brand sender name, the instance link and no body', async () => {
    const w = await world();
    await send(w, 'owner', ['member'], {
      title: 'Plans for next week',
      body: 'BODY-MARKER-4410 private detail',
      extra: { message: 'Look at this first' },
    });
    // Inside the window nothing is queued, so nothing is sent.
    await consume(w);
    expect(await dispatch(w, 59)).toEqual({ sent: 0, failed: 0, retried: 0 });
    expect(await mailTo(w.f.members.member.email)).toEqual([]);

    await release(w);
    await consume(w);
    expect(await dispatch(w, 70)).toEqual({ sent: 1, failed: 0, retried: 0 });
    // A second run sends nothing more.
    expect(await dispatch(w, 71)).toEqual({ sent: 0, failed: 0, retried: 0 });

    const found = await mailTo(w.f.members.member.email);
    expect(found).toHaveLength(1);
    const mail = await detail(found[0]?.ID ?? '');
    expect(mail.From).toEqual({ Name: brand.emailSenderName, Address: brand.emailSenderAddress });
    expect(mail.Subject).toContain('Plans for next week');
    for (const part of [mail.Text, mail.HTML]) {
      expect(part).toContain(`${APP_URL}/inbox`);
      expect(part).toContain('Look at this first');
      expect(part).not.toContain('BODY-MARKER-4410');
    }
    expect(mail.Subject).not.toContain('BODY-MARKER-4410');
  });

  it('a nudge produces a mail', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member'], { title: 'Still waiting' });
    await release(w);
    got(
      await nudgeHandoff(
        w.db.orm,
        await actorOf(w.db, w.f, 'owner'),
        sent.id,
        w.f.members.member.id,
        { now: clock(at(100)) },
      ),
    );
    await consume(w);
    expect((await dispatch(w, 110)).sent).toBe(2);
    const found = await mailTo(w.f.members.member.email);
    expect(found).toHaveLength(2);
    expect(found.some((m) => m.Subject.includes('Still waiting'))).toBe(true);
  });

  it('the mail headers contain no extra Bcc or Cc for a hostile title or name', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member']);
    await w.db.orm
      .update(handoff)
      .set({ title: 'Hello\r\nBcc: spy@example.test\r\nCc: spy2@example.test' })
      .where(eq(handoff.id, sent.id));
    await w.db.orm
      .update(member)
      .set({ name: 'Ada\r\nBcc: spy3@example.test' })
      .where(eq(member.id, w.f.members.owner.id));
    await release(w);
    await consume(w);
    expect((await dispatch(w, 70)).sent).toBe(1);

    const found = await mailTo(w.f.members.member.email);
    expect(found).toHaveLength(1);
    const id = found[0]?.ID ?? '';
    const mail = await detail(id);
    expect(mail.Subject).not.toMatch(/[\r\n]/);
    expect(mail.Bcc ?? []).toEqual([]);
    expect(mail.Cc ?? []).toEqual([]);
    const all = await headers(id);
    const names = Object.keys(all).map((name) => name.toLowerCase());
    expect(names).not.toContain('bcc');
    expect(names).not.toContain('cc');
    expect(all.Subject ?? all.subject).toHaveLength(1);
    // Nobody the title named got a copy.
    for (const spy of ['spy', 'spy2', 'spy3']) {
      expect(await mailTo(`${spy}@example.test`)).toEqual([]);
    }
  });
});
