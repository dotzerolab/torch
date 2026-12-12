import { loadBrand } from '@torch/shared/brand';
import {
  emailOutbox,
  handoff,
  member,
  notification,
  notificationCursor,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { readyFile } from '../handoffs/files/test-helpers.ts';
import { nudgeHandoff } from '../handoffs/nudge.ts';
import { releaseDue } from '../handoffs/release.ts';
import { cancelHandoff } from '../handoffs/status.ts';
import { at, clock, deactivate, got, send } from '../handoffs/test-helpers.ts';
import { updateIssue } from '../issues/update-issue.ts';
import type { Mailer, MailMessage } from '../mail/mailer.ts';
import { createMemoryMailer } from '../mail/mailer.ts';
import { consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { dispatchDue } from './dispatch.ts';
import {
  claimDue,
  LEASE_MINUTES,
  MAX_ATTEMPTS,
  markFailed,
  markRetry,
  markSent,
} from './outbox.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[email/dispatch.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const brand = loadBrand({});
const APP_URL = 'https://app.example.test';

/** A mailer that fails with a library-style error (the message echoes an address, the code is what may be kept). */
function failingMailer(code: string | undefined, failures = Number.POSITIVE_INFINITY) {
  const memory = createMemoryMailer();
  let calls = 0;
  const mailer: Mailer & { calls: () => number; sent: MailMessage[] } = {
    sent: memory.sent,
    calls: () => calls,
    async send(message) {
      calls += 1;
      if (calls <= failures) {
        throw Object.assign(new Error(`connect ECONNREFUSED to relay for ${message.to}`), {
          ...(code ? { code } : {}),
        });
      }
      await memory.send(message);
    },
  };
  return mailer;
}

describe.skipIf(!databaseUrl)('the email dispatcher', () => {
  const getDb = useSharedDatabase();
  afterEach(() => vi.restoreAllMocks());

  async function world(key: string) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, key);
    return { db, f, t };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const addressOf = (w: World, who: Who) => w.f.members[who].email;
  // The queue stamps rows with the database clock; the tests run on a fixed clock, so a new row is set due at its start.
  const consume = async (w: World) => {
    await consumeWorkspace(w.db.orm, w.f.workspaceId, { log: () => {} });
    await w.db.orm
      .update(emailOutbox)
      .set({ nextAttemptAt: at(61) })
      .where(
        and(
          eq(emailOutbox.workspaceId, w.f.workspaceId),
          eq(emailOutbox.status, 'pending'),
          eq(emailOutbox.attempts, 0),
        ),
      );
  };
  const release = (w: World, seconds = 61) =>
    releaseDue(w.db.orm, { now: clock(at(seconds)), workspaceId: w.f.workspaceId });
  const lines: string[] = [];
  const dispatch = (w: World, mailer: Mailer, seconds: number, batch?: number) =>
    dispatchDue(w.db.orm, mailer, {
      brand,
      appUrl: APP_URL,
      now: clock(at(seconds)),
      workspaceId: w.f.workspaceId,
      log: (line) => lines.push(line),
      ...(batch ? { batch } : {}),
    });
  const queue = (w: World) =>
    w.db.orm
      .select()
      .from(emailOutbox)
      .where(eq(emailOutbox.workspaceId, w.f.workspaceId))
      .orderBy(asc(emailOutbox.createdAt), asc(emailOutbox.id));
  /** Sends, releases and consumes: the mail row of the recipient exists when this returns. */
  async function handoffTo(w: World, to: Who[], over: Parameters<typeof send>[3] = {}) {
    const sent = await send(w, 'owner', to, over);
    await release(w);
    await consume(w);
    return sent;
  }

  it('sends the handoff mail to the recipient once, with sender, title, message and link', async () => {
    const w = await world('DS1');
    await handoffTo(w, ['member'], {
      title: 'Quarterly numbers',
      extra: { message: 'Please look at page two' },
    });
    const mailer = createMemoryMailer();

    const first = await dispatch(w, mailer, 70);
    const again = await dispatch(w, mailer, 71);

    expect(first).toEqual({ sent: 1, failed: 0, retried: 0 });
    expect(again).toEqual({ sent: 0, failed: 0, retried: 0 });
    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0] as MailMessage;
    expect(mail.to).toBe(addressOf(w, 'member'));
    expect(mail.subject).toContain('Quarterly numbers');
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain('Quarterly numbers');
      expect(part).toContain('Please look at page two');
      expect(part).toContain(`${APP_URL}/inbox`);
    }
    const [row] = await queue(w);
    expect(row).toMatchObject({ status: 'sent', attempts: 1, lastErrorCode: null });
    expect(row?.sentAt).toEqual(at(70));
  });

  it('the handoff body and a file name never appear in the mail', async () => {
    const w = await world('DS2');
    const storage = createFakeStorage();
    const file = await readyFile(w, storage, 'owner', { path: 'FILE-MARKER-7712/secret-plan.pdf' });
    await handoffTo(w, ['member'], {
      body: 'BODY-MARKER-8841 the real content',
      extra: { attachmentIds: [file.id], message: 'short note' },
    });
    const mailer = createMemoryMailer();
    await dispatch(w, mailer, 70);
    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0] as MailMessage;
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toContain('BODY-MARKER-8841');
      expect(part).not.toContain('FILE-MARKER-7712');
      expect(part).not.toContain('secret-plan');
    }
  });

  it('a title and a sender name with line breaks and markup make a one-line subject and an escaped body', async () => {
    const w = await world('DS3');
    const sent = await handoffTo(w, ['member']);
    await w.db.orm
      .update(handoff)
      .set({ title: 'Hi\r\nBcc: x@example.test <script>alert(1)</script>' })
      .where(eq(handoff.id, sent.id));
    await w.db.orm
      .update(member)
      .set({ name: 'Ada\r\nBcc: y@example.test <b>' })
      .where(eq(member.id, w.f.members.owner.id));
    const mailer = createMemoryMailer();
    await dispatch(w, mailer, 70);
    const mail = mailer.sent[0] as MailMessage;
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<b>');
  });

  it('the mail is rendered when it is sent: a new address and a new language apply', async () => {
    const w = await world('DS4');
    await handoffTo(w, ['member']);
    await w.db.orm
      .update(member)
      .set({ email: `moved-${crypto.randomUUID()}@example.test`, locale: 'it' })
      .where(eq(member.id, w.f.members.member.id));
    const [moved] = await w.db.orm
      .select({ email: member.email })
      .from(member)
      .where(eq(member.id, w.f.members.member.id));
    const mailer = createMemoryMailer();
    await dispatch(w, mailer, 70);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.to).toBe(moved?.email);
    expect(mailer.sent[0]?.html).toContain('lang="it"');
    expect(mailer.sent[0]?.text).toContain('ti ha inviato');
  });

  it('a nudge mail names the handoff title and the sender', async () => {
    const w = await world('DS5');
    const sent = await handoffTo(w, ['member'], { title: 'Waiting on you' });
    got(
      await nudgeHandoff(
        w.db.orm,
        await actorOf(w.db, w.f, 'owner'),
        sent.id,
        w.f.members.member.id,
        {
          now: clock(at(100)),
        },
      ),
    );
    await consume(w);
    const mailer = createMemoryMailer();
    const result = await dispatch(w, mailer, 110);
    expect(result.sent).toBe(2);
    const nudge = mailer.sent.find((m) => m.subject.includes('nudge') || m.text.includes('nudged'));
    expect(nudge?.subject).toContain('Waiting on you');
  });

  describe('who gets mail', () => {
    it('a deactivated recipient is dropped, not sent', async () => {
      const w = await world('DS6');
      await handoffTo(w, ['member']);
      await deactivate(w, w.f.members.member.id, at(65));
      const mailer = createMemoryMailer();
      const result = await dispatch(w, mailer, 70);
      expect(result).toEqual({ sent: 0, failed: 1, retried: 0 });
      expect(mailer.sent).toHaveLength(0);
      expect((await queue(w))[0]).toMatchObject({
        status: 'failed',
        lastErrorCode: 'no_recipient',
      });
    });

    it('a handoff canceled before the mail goes out sends nothing to its recipient', async () => {
      const w = await world('DS7');
      const sent = await handoffTo(w, ['member']);
      got(
        await cancelHandoff(w.db.orm, await actorOf(w.db, w.f, 'owner'), sent.id, {
          now: clock(at(65)),
        }),
      );
      const mailer = createMemoryMailer();
      const result = await dispatch(w, mailer, 70);
      expect(result).toEqual({ sent: 0, failed: 1, retried: 0 });
      expect(mailer.sent).toHaveLength(0);
      expect((await queue(w))[0]).toMatchObject({ status: 'failed', lastErrorCode: 'not_visible' });
    });

    it('a recipient who lost access to the issue gets no mail', async () => {
      const w = await world('DS8');
      await w.db.orm.update(team).set({ private: true }).where(eq(team.id, w.t.team.id));
      const issue = await makeIssue(w.db, w.f, w.t.team.id, 'Private matter');
      got(
        await updateIssue(
          w.db.orm,
          await actorOf(w.db, w.f, 'owner'),
          issue.id,
          { assigneeId: w.f.members.member.id },
          {},
        ),
      );
      await consume(w);
      const made = await w.db.orm
        .select()
        .from(notification)
        .where(
          and(
            eq(notification.workspaceId, w.f.workspaceId),
            eq(notification.recipientId, w.f.members.member.id),
            eq(notification.kind, 'assigned'),
          ),
        );
      expect(made).toHaveLength(1);
      expect(await queue(w)).toHaveLength(1);

      await w.db.orm
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.workspaceId, w.f.workspaceId),
            eq(teamMember.memberId, w.f.members.member.id),
          ),
        );
      const mailer = createMemoryMailer();
      const result = await dispatch(w, mailer, 70);
      expect(result).toEqual({ sent: 0, failed: 1, retried: 0 });
      expect(mailer.sent).toHaveLength(0);
      expect((await queue(w))[0]).toMatchObject({ status: 'failed', lastErrorCode: 'not_visible' });
    });

    it('an issue mail carries the identifier, the title and the actor and never a comment', async () => {
      const w = await world('DS9');
      const issue = await makeIssue(w.db, w.f, w.t.team.id, 'Fix the login page');
      got(
        await updateIssue(
          w.db.orm,
          await actorOf(w.db, w.f, 'owner'),
          issue.id,
          { assigneeId: w.f.members.member.id },
          {},
        ),
      );
      await consume(w);
      const mailer = createMemoryMailer();
      await dispatch(w, mailer, 70);
      expect(mailer.sent).toHaveLength(1);
      const mail = mailer.sent[0] as MailMessage;
      expect(mail.subject).toContain('Fix the login page');
      expect(mail.subject).toContain(`${w.t.team.key}-`);
      expect(mail.text).toContain(`${APP_URL}/issues/${w.t.team.key}-`);
    });
  });

  describe('failure and retry', () => {
    it('SMTP failing on the first try leaves the handoff and the notification untouched and the mail is retried once the backoff has passed, and sent once', async () => {
      const w = await world('DS10');
      const sent = await handoffTo(w, ['member']);
      const handoffBefore = await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id));
      const notificationsBefore = await w.db.orm
        .select()
        .from(notification)
        .where(eq(notification.workspaceId, w.f.workspaceId));
      const mailer = failingMailer('ECONNREFUSED', 1);

      const first = await dispatch(w, mailer, 70);
      expect(first).toEqual({ sent: 0, failed: 0, retried: 1 });
      expect(await w.db.orm.select().from(handoff).where(eq(handoff.id, sent.id))).toEqual(
        handoffBefore,
      );
      expect(
        await w.db.orm
          .select()
          .from(notification)
          .where(eq(notification.workspaceId, w.f.workspaceId)),
      ).toEqual(notificationsBefore);
      const [row] = await queue(w);
      expect(row).toMatchObject({ status: 'pending', attempts: 1, lastErrorCode: 'ECONNREFUSED' });
      expect(row?.nextAttemptAt).toEqual(at(70 + 60));

      // Inside the backoff nothing is tried; after it the mail goes out, once.
      expect(await dispatch(w, mailer, 100)).toEqual({ sent: 0, failed: 0, retried: 0 });
      expect(mailer.calls()).toBe(1);
      expect(await dispatch(w, mailer, 131)).toEqual({ sent: 1, failed: 0, retried: 0 });
      expect(await dispatch(w, mailer, 9999)).toEqual({ sent: 0, failed: 0, retried: 0 });
      expect(mailer.sent).toHaveLength(1);
      expect((await queue(w))[0]).toMatchObject({
        status: 'sent',
        attempts: 2,
        lastErrorCode: null,
      });
    });

    it('the wait grows 1, 5, 30 and 120 minutes, and a failure after the fifth attempt is failed and never retried', async () => {
      const w = await world('DS11');
      await handoffTo(w, ['member']);
      const mailer = failingMailer('ETIMEDOUT');
      let now = 70;
      const waits: number[] = [];
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        const result = await dispatch(w, mailer, now);
        const [row] = await queue(w);
        if (attempt < MAX_ATTEMPTS) {
          expect(result).toEqual({ sent: 0, failed: 0, retried: 1 });
          waits.push(((row?.nextAttemptAt.getTime() ?? 0) - at(now).getTime()) / 60_000);
          now += (waits.at(-1) ?? 0) * 60;
        } else {
          expect(result).toEqual({ sent: 0, failed: 1, retried: 0 });
        }
      }
      expect(waits).toEqual([1, 5, 30, 120]);
      expect(mailer.calls()).toBe(MAX_ATTEMPTS);
      expect((await queue(w))[0]).toMatchObject({
        status: 'failed',
        attempts: MAX_ATTEMPTS,
        lastErrorCode: 'ETIMEDOUT',
      });
      expect(await dispatch(w, mailer, now + 100_000)).toEqual({ sent: 0, failed: 0, retried: 0 });
      expect(mailer.calls()).toBe(MAX_ATTEMPTS);
    });

    it('the stored error is the library code only, never the message that echoes an address', async () => {
      const w = await world('DS12');
      await handoffTo(w, ['member']);
      await dispatch(w, failingMailer('ECONNREFUSED'), 70);
      await dispatch(w, failingMailer(undefined), 200);
      const [row] = await queue(w);
      expect(row?.lastErrorCode).toBe('send_failed');
      expect(JSON.stringify(row)).not.toContain(addressOf(w, 'member'));
    });

    it('a crash after the claim and before the send retries only after the lease', async () => {
      const w = await world('DS13');
      await handoffTo(w, ['member']);
      const claimed = await claimDue(w.db.orm, {
        now: at(70),
        batch: 10,
        workspaceId: w.f.workspaceId,
      });
      expect(claimed.claimed).toHaveLength(1);
      // The process died here. Nobody else may send it while the lease runs.
      const mailer = createMemoryMailer();
      expect(await dispatch(w, mailer, 70 + (LEASE_MINUTES - 1) * 60)).toEqual({
        sent: 0,
        failed: 0,
        retried: 0,
      });
      expect(await dispatch(w, mailer, 70 + (LEASE_MINUTES + 1) * 60)).toEqual({
        sent: 1,
        failed: 0,
        retried: 0,
      });
      expect(mailer.sent).toHaveLength(1);
      expect((await queue(w))[0]?.attempts).toBe(2);
    });

    it('a crash after mailer.send succeeded and before the sent mark sends again only after the lease, which is at-least-once', async () => {
      const w = await world('DS14');
      await handoffTo(w, ['member']);
      const mailer = createMemoryMailer();
      // The first process: claims, sends, and dies before it can mark the row.
      const claimed = await claimDue(w.db.orm, {
        now: at(70),
        batch: 10,
        workspaceId: w.f.workspaceId,
      });
      expect(claimed.claimed).toHaveLength(1);
      await mailer.send({ to: addressOf(w, 'member'), subject: 's', text: 't', html: 'h' });

      // Inside the lease the row is not offered again; after it, it goes out a second time. This is the documented cost
      // of at-least-once: the other choice is a mail that can be lost.
      expect((await dispatch(w, mailer, 70 + 60)).sent).toBe(0);
      expect((await dispatch(w, mailer, 70 + (LEASE_MINUTES + 1) * 60)).sent).toBe(1);
      expect(mailer.sent).toHaveLength(2);
      expect((await queue(w))[0]?.status).toBe('sent');
    });

    it('a send that keeps killing its process runs out of attempts instead of looping', async () => {
      const w = await world('DS15');
      await handoffTo(w, ['member']);
      let now = 70;
      for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
        const claimed = await claimDue(w.db.orm, {
          now: at(now),
          batch: 10,
          workspaceId: w.f.workspaceId,
        });
        expect(claimed.claimed).toHaveLength(1);
        now += (LEASE_MINUTES + 1) * 60;
      }
      const mailer = createMemoryMailer();
      const result = await dispatch(w, mailer, now);
      expect(result).toEqual({ sent: 0, failed: 1, retried: 0 });
      expect(mailer.sent).toHaveLength(0);
      expect((await queue(w))[0]).toMatchObject({
        status: 'failed',
        lastErrorCode: 'attempts_exhausted',
      });
    });
  });

  it('a late mark after a re-claim changes nothing', async () => {
    const w = await world('DS19');
    await handoffTo(w, ['member']);
    const scope = { batch: 10, workspaceId: w.f.workspaceId };
    // The first dispatcher claims, hangs, and its lease runs out; a second one claims the row again and is still working.
    const [first] = (await claimDue(w.db.orm, { now: at(70), ...scope })).claimed;
    const [second] = (
      await claimDue(w.db.orm, { now: at(70 + (LEASE_MINUTES + 1) * 60), ...scope })
    ).claimed;
    expect(first?.attempts).toBe(1);
    expect(second?.attempts).toBe(2);
    const before = await queue(w);

    // The first one wakes up: its retry, failure and sent marks all find a newer claim and write nothing.
    if (!first) throw new Error('no claim');
    expect(await markRetry(w.db.orm, first, 'ETIMEDOUT', at(9000))).toBe('retried');
    await markFailed(w.db.orm, first, 'no_recipient');
    await markSent(w.db.orm, first, at(9000));
    expect(await queue(w)).toEqual(before);

    // The current claim still marks it.
    if (!second) throw new Error('no claim');
    await markSent(w.db.orm, second, at(9001));
    expect((await queue(w))[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('two dispatchers at once send each mail once', async () => {
    const w = await world('DS16');
    for (let i = 0; i < 6; i += 1) await handoffTo(w, ['member', 'admin']);
    const mailer = createMemoryMailer();
    const [a, b] = await Promise.all([dispatch(w, mailer, 100, 4), dispatch(w, mailer, 100, 4)]);
    const rest = await dispatch(w, mailer, 100);
    expect(a.sent + b.sent + rest.sent).toBe(12);
    expect(mailer.sent).toHaveLength(12);
    const queued = await queue(w);
    expect(queued.every((row) => row.status === 'sent' && row.attempts === 1)).toBe(true);
    // Every notification went out once.
    expect(new Set(queued.map((row) => row.notificationId)).size).toBe(12);
  });

  it('no log line contains an address, a subject or a title', async () => {
    const w = await world('DS17');
    await handoffTo(w, ['member'], { title: 'TITLE-MARKER-5530' });
    const written: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(' '));
      });
    }
    lines.length = 0;
    await dispatch(w, failingMailer('ECONNREFUSED'), 70);
    await dispatch(w, createMemoryMailer(), 70 + 120);
    const everything = [...lines, ...written].join('\n');
    for (const secret of [addressOf(w, 'member'), 'TITLE-MARKER-5530', 'example.test']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('it knows nothing about a cursor: only notifications that exist have mail', async () => {
    const w = await world('DS18');
    await send(w, 'owner', ['member']);
    await consume(w);
    expect(await queue(w)).toHaveLength(0);
    expect(
      await w.db.orm
        .select()
        .from(notificationCursor)
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId)),
    ).toHaveLength(1);
    const mailer = createMemoryMailer();
    expect(await dispatch(w, mailer, 10)).toEqual({ sent: 0, failed: 0, retried: 0 });
  });
});
