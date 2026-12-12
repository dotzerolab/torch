import {
  emailOutbox,
  event,
  eventSequence,
  handoff,
  issueSubscriber,
  member,
  notification,
  notificationCursor,
  notificationPreference,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment, deleteComment, editComment } from '../comments/service.ts';
import { nudgeHandoff } from '../handoffs/nudge.ts';
import { releaseDue } from '../handoffs/release.ts';
import { closeFor, setRecipientStatus } from '../handoffs/status.ts';
import { at, clock, got, send } from '../handoffs/test-helpers.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { spyOnPool } from '../test/statement-spy.ts';
import { consumeAll, consumeWorkspace } from './consume.ts';
import { NOTIFICATION_DATA_KEYS, NOTIFICATION_KIND_IDS, NOTIFICATION_KINDS } from './kinds.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[notifications/consume.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('the notification consumer', () => {
  const getDb = useSharedDatabase();

  async function world(key: string) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(db, f, key);
    const target = await makeIssue(db, f, t.team.id, 'Discuss this');
    return { db, f, t, issue: target };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const handle = (w: World, who: Who) => w.f.members[who].handle;
  const run = (w: World, log: (line: string) => void = () => {}) =>
    consumeWorkspace(w.db.orm, w.f.workspaceId, { log });
  const release = (w: World, seconds = 61) =>
    releaseDue(w.db.orm, { now: clock(at(seconds)), workspaceId: w.f.workspaceId });
  const rows = (w: World) =>
    w.db.orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, w.f.workspaceId))
      .orderBy(asc(notification.createdAt), asc(notification.id));
  const forWho = async (w: World, who: Who, kind?: string) =>
    (await rows(w)).filter(
      (row) => row.recipientId === w.f.members[who].id && (!kind || row.kind === kind),
    );
  const comments = async (w: World, who: Who, body: string) => {
    const made = got(
      await createComment(w.db.orm, await actorOf(w.db, w.f, who), w.issue.id, { body }),
    );
    return made.value.id;
  };
  const subscribe = (w: World, who: Who) =>
    w.db.orm.insert(issueSubscriber).values({
      workspaceId: w.f.workspaceId,
      teamId: w.t.team.id,
      issueId: w.issue.id,
      memberId: w.f.members[who].id,
    });

  describe('handoffs', () => {
    it('a handoff.sent makes one handoff_received per recipient and none for the sender', async () => {
      const w = await world('HR1');
      const sent = await send(w, 'owner', ['member', 'admin']);
      await release(w);
      await run(w);

      const all = await rows(w);
      expect(all.map((row) => [row.recipientId, row.kind, row.handoffId]).sort()).toEqual(
        [
          [w.f.members.member.id, 'handoff_received', sent.id],
          [w.f.members.admin.id, 'handoff_received', sent.id],
        ].sort(),
      );
      expect(all.every((row) => row.actorId === w.f.members.owner.id)).toBe(true);
      expect(await forWho(w, 'owner')).toHaveLength(0);
    });

    it('nothing exists for a handoff before it is released', async () => {
      const w = await world('HR2');
      await send(w, 'owner', ['member']);
      await run(w);
      expect(await rows(w)).toHaveLength(0);

      await release(w);
      await run(w);
      expect(await forWho(w, 'member', 'handoff_received')).toHaveLength(1);
    });

    it('a nudge notifies that recipient once per nudge, and a close by the sender notifies nobody', async () => {
      const w = await world('HR3');
      const sent = await send(w, 'owner', ['member', 'admin']);
      await release(w);
      const owner = await actorOf(w.db, w.f, 'owner');
      got(
        await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, {
          now: clock(at(100)),
        }),
      );
      got(
        await closeFor(w.db.orm, owner, sent.id, [w.f.members.admin.id], { now: clock(at(110)) }),
      );
      await run(w);

      const nudges = await forWho(w, 'member', 'handoff_nudged');
      expect(nudges).toHaveLength(1);
      expect(nudges[0]?.data).toEqual({ nudgeCount: 1 });
      expect(await forWho(w, 'admin', 'handoff_nudged')).toHaveLength(0);
      expect(await forWho(w, 'owner')).toHaveLength(0);
      // Nudged a second time an hour later: a second row.
      got(
        await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, {
          now: clock(at(3700)),
        }),
      );
      await run(w);
      expect(await forWho(w, 'member', 'handoff_nudged')).toHaveLength(2);
    });

    it('the sender is told when a recipient reaches done, and only then', async () => {
      const w = await world('HR4');
      const sent = await send(w, 'owner', ['member', 'admin']);
      await release(w);
      const member = await actorOf(w.db, w.f, 'member');
      const owner = await actorOf(w.db, w.f, 'owner');
      got(await setRecipientStatus(w.db.orm, member, sent.id, 'working', { now: clock(at(70)) }));
      await run(w);
      expect(await forWho(w, 'owner', 'handoff_done')).toHaveLength(0);

      got(await setRecipientStatus(w.db.orm, member, sent.id, 'done', { now: clock(at(80)) }));
      got(await closeFor(w.db.orm, owner, sent.id, [w.f.members.admin.id], { now: clock(at(90)) }));
      await run(w);
      const told = await forWho(w, 'owner', 'handoff_done');
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ actorId: w.f.members.member.id, handoffId: sent.id });
      expect(await forWho(w, 'member', 'handoff_done')).toHaveLength(0);
      expect(await forWho(w, 'admin', 'handoff_done')).toHaveLength(0);

      // Reopened and finished again: told again.
      got(await setRecipientStatus(w.db.orm, member, sent.id, 'working', { now: clock(at(100)) }));
      got(await setRecipientStatus(w.db.orm, member, sent.id, 'done', { now: clock(at(110)) }));
      await run(w);
      expect(await forWho(w, 'owner', 'handoff_done')).toHaveLength(2);
    });

    it('an event that names a person who is not a recipient makes nothing for them', async () => {
      const w = await world('HR5');
      const sent = await send(w, 'owner', ['member']);
      await release(w);
      await w.db.orm.insert(event).values({
        workspaceId: w.f.workspaceId,
        teamId: null,
        type: 'handoff.sent',
        version: 1,
        client: 'system',
        actorId: w.f.members.owner.id,
        subjectType: 'handoff',
        subjectId: sent.id,
        data: {
          handoffId: sent.id,
          number: 1,
          recipientIds: [w.f.members.guest.id, w.f.members.admin.id],
        },
      });
      await run(w);
      expect((await rows(w)).map((row) => row.recipientId)).toEqual([w.f.members.member.id]);
    });

    it('a handoff that is gone makes nothing and does not stop the consumer', async () => {
      const w = await world('HR6');
      const sent = await send(w, 'owner', ['member']);
      await release(w);
      await w.db.orm.delete(handoff).where(eq(handoff.id, sent.id));
      await w.db.orm.insert(event).values({
        workspaceId: w.f.workspaceId,
        teamId: null,
        type: 'handoff.nudged',
        version: 1,
        client: 'web',
        actorId: w.f.members.owner.id,
        subjectType: 'handoff',
        subjectId: sent.id,
        data: { handoffId: sent.id, recipientId: w.f.members.member.id, nudgeCount: 1 },
      });
      await expect(run(w)).resolves.toMatchObject({ processed: 3 });
      expect(await rows(w)).toHaveLength(0);
    });
  });

  describe('safety of the cursor', () => {
    it('running the consumer twice, or after a crash between insert and cursor update, makes no duplicate', async () => {
      const w = await world('CRS');
      await send(w, 'owner', ['member', 'admin']);
      await release(w);

      // The crash: the statement that moves the cursor is refused, so the transaction rolls back after the insert.
      const spy = spyOnPool(w.db.pool, {
        before: async (text) => {
          if (/^update "notification_cursor"/i.test(text.trim())) throw new Error('killed');
        },
      });
      try {
        await expect(run(w)).rejects.toThrow();
      } finally {
        spy.stop();
      }
      expect(await rows(w)).toHaveLength(0);
      const [cursor] = await w.db.orm
        .select()
        .from(notificationCursor)
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId));
      expect(cursor === undefined || cursor.lastSeq === 0).toBe(true);

      await run(w);
      const once = await rows(w);
      expect(once).toHaveLength(2);
      await run(w);
      // And a replay from an older cursor writes nothing twice either.
      await w.db.orm
        .update(notificationCursor)
        .set({ lastSeq: 0 })
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId));
      await run(w);
      expect((await rows(w)).map((row) => row.id)).toEqual(once.map((row) => row.id));
    });

    it('the cursor never skips: 50 concurrent writers and one consumer produce every expected notification exactly once', async () => {
      const w = await world('CNC');
      const target = handle(w, 'member');
      const committed: string[] = [];
      let writing = true;
      const writers = Promise.all(
        Array.from({ length: 50 }, async (_, index) => {
          await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 120)));
          const author = await actorOf(w.db, w.f, index % 2 === 0 ? 'owner' : 'admin');
          // Every fifth writer is refused (a parent that does not exist): it writes no event and no comment.
          const input =
            index % 5 === 4
              ? { body: `ping @${target}`, parentId: '00000000-0000-4000-8000-00000000dead' }
              : { body: `ping @${target} (${index})` };
          const made = await createComment(w.db.orm, author, w.issue.id, input);
          if (made.ok) committed.push(made.value.id);
        }),
      ).finally(() => {
        writing = false;
      });
      const consumer = (async () => {
        while (writing) {
          await run(w);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })();
      await Promise.all([writers, consumer]);
      await run(w);

      expect(committed).toHaveLength(40);
      const made = await forWho(w, 'member', 'mention');
      expect(made.map((row) => row.commentId).sort()).toEqual([...committed].sort());
    });

    it('a cursor older than pruned_through jumps forward instead of failing, and logs one warning line with the number of events skipped', async () => {
      const w = await world('PRN');
      for (const body of ['one', 'two', `three @${handle(w, 'member')}`]) {
        await comments(w, 'owner', body);
      }
      // The issue.created event of the fixture issue is number 1; the three comments are 2, 3, 4.
      await w.db.orm
        .insert(notificationCursor)
        .values({ workspaceId: w.f.workspaceId, lastSeq: 0 });
      await w.db.orm
        .delete(event)
        .where(and(eq(event.workspaceId, w.f.workspaceId), inArray(event.seq, [1, 2, 3])));
      await w.db.orm
        .update(eventSequence)
        .set({ prunedThrough: 3 })
        .where(eq(eventSequence.workspaceId, w.f.workspaceId));

      const lines: string[] = [];
      await run(w, (line) => lines.push(line));

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('3 events');
      expect(lines[0]).not.toContain('three');
      expect(await forWho(w, 'member', 'mention')).toHaveLength(1);
      const [cursor] = await w.db.orm
        .select()
        .from(notificationCursor)
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId));
      expect(cursor?.lastSeq).toBe(4);
    });

    it('an event type with no kind is skipped and the cursor still advances', async () => {
      const w = await world('SKP');
      await w.db.orm.insert(event).values({
        workspaceId: w.f.workspaceId,
        teamId: w.t.team.id,
        type: 'project.update_posted',
        version: 1,
        client: 'web',
        actorId: w.f.members.owner.id,
        subjectType: 'project',
        subjectId: crypto.randomUUID(),
        data: {},
      });
      const [head] = await w.db.orm
        .select()
        .from(eventSequence)
        .where(eq(eventSequence.workspaceId, w.f.workspaceId));
      await run(w);
      expect(await rows(w)).toHaveLength(0);
      const [cursor] = await w.db.orm
        .select()
        .from(notificationCursor)
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId));
      expect(cursor?.lastSeq).toBe(head?.lastSeq);
      expect((await run(w)).processed).toBe(0);
    });

    it('an event with a malformed id is skipped and does not stall the cursor', async () => {
      const w = await world('BAD');
      for (const [type, data] of [
        ['comment.created', { commentId: 'not-a-uuid' }],
        ['handoff.nudged', { recipientId: 'nope', nudgeCount: 1 }],
        ['handoff.recipient_status_changed', { recipientId: 12, to: 'done' }],
        ['issue.assigned', { changes: { assigneeId: { after: "x' or '1'='1" } } }],
      ] as const) {
        await w.db.orm.insert(event).values({
          workspaceId: w.f.workspaceId,
          teamId: null,
          type,
          version: 1,
          client: 'web',
          actorId: w.f.members.owner.id,
          subjectType: 'issue',
          subjectId: crypto.randomUUID(),
          data,
        });
      }
      await comments(w, 'owner', `@${handle(w, 'member')} after the bad ones`);
      await expect(run(w)).resolves.toMatchObject({ processed: 6 });
      expect((await rows(w)).map((row) => row.kind)).toEqual(['mention']);
    });

    it('processes a long outbox in several batches and consumeAll serves each workspace on its own', async () => {
      const a = await world('BTA');
      const b = await world('BTB');
      for (let i = 0; i < 7; i++) await comments(a, 'owner', `hello @${handle(a, 'member')} ${i}`);
      await comments(b, 'owner', `hello @${handle(b, 'member')}`);
      const result = await consumeAll(a.db.orm, { batch: 3, log: () => {} });
      expect(result.failed).toEqual([]);
      // One issue.created per world, plus the comments: 1 + 7 and 1 + 1.
      expect(result.processed).toBe(10);
      expect(await forWho(a, 'member', 'mention')).toHaveLength(7);
      expect(await forWho(b, 'member', 'mention')).toHaveLength(1);
      expect((await consumeAll(a.db.orm)).processed).toBe(0);
    });
  });

  describe('mentions', () => {
    it('a mention in a comment notifies the person once, and an actor never notifies themselves', async () => {
      const w = await world('MN1');
      const id = await comments(
        w,
        'owner',
        `look @${handle(w, 'member')} and @${handle(w, 'owner')}`,
      );
      await run(w);
      const made = await forWho(w, 'member', 'mention');
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({
        commentId: id,
        issueId: w.issue.id,
        actorId: w.f.members.owner.id,
        data: { source: 'comment' },
      });
      expect(await forWho(w, 'owner')).toHaveLength(0);
    });

    it('a mention of a person who cannot see the issue team makes none', async () => {
      const w = await world('MN2');
      const stranger = await addMember(w.db.orm, w.f.workspaceId, 'guest');
      const privateTeam = await freshTeam(w.db, w.f, 'MNP');
      await w.db.orm.update(team).set({ private: true }).where(eq(team.id, privateTeam.team.id));
      await w.db.orm
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.teamId, privateTeam.team.id),
            eq(teamMember.memberId, w.f.members.member.id),
          ),
        );
      const hidden = await makeIssue(w.db, w.f, privateTeam.team.id, 'Hidden');
      got(
        await createComment(w.db.orm, await actorOf(w.db, w.f, 'owner'), w.issue.id, {
          body: `@${stranger.handle}`,
        }),
      );
      got(
        await createComment(w.db.orm, await actorOf(w.db, w.f, 'owner'), hidden.id, {
          body: `@${handle(w, 'member')}`,
        }),
      );
      await run(w);
      expect(await rows(w)).toHaveLength(0);
    });

    it('a mention in a code span makes none', async () => {
      const w = await world('MN3');
      await comments(w, 'owner', `run \`@${handle(w, 'member')}\` first`);
      await run(w);
      expect(await rows(w)).toHaveLength(0);
    });

    it('editing a comment to add a second mention notifies only the second person', async () => {
      const w = await world('MN4');
      const id = await comments(w, 'owner', `first @${handle(w, 'member')}`);
      await run(w);
      expect(await rows(w)).toHaveLength(1);

      got(
        await editComment(w.db.orm, await actorOf(w.db, w.f, 'owner'), id, {
          body: `first @${handle(w, 'member')} and @${handle(w, 'admin')}`,
        }),
      );
      await run(w);

      expect(await forWho(w, 'member', 'mention')).toHaveLength(1);
      expect(await forWho(w, 'admin', 'mention')).toHaveLength(1);
    });

    it('a mention of a service account handle, or of a deactivated member, makes none', async () => {
      const w = await world('MN5');
      const [service] = await w.db.orm
        .insert(member)
        .values({
          workspaceId: w.f.workspaceId,
          email: 'svc-12345678@service.invalid',
          name: 'Integrator',
          handle: 'svc-12345678',
          role: 'guest',
          kind: 'service',
        })
        .returning();
      await w.db.orm.insert(teamMember).values({
        workspaceId: w.f.workspaceId,
        teamId: w.t.team.id,
        memberId: service?.id ?? '',
      });
      await w.db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(eq(member.id, w.f.members.guest.id));
      await comments(w, 'owner', `@svc-12345678 @${handle(w, 'guest')}`);
      await run(w);
      expect(await rows(w)).toHaveLength(0);
    });

    it('a mention in an issue description notifies once, and a newly added mention notifies the new person', async () => {
      const w = await world('MN6');
      const owner = await actorOf(w.db, w.f, 'owner');
      const base = await makeIssue(w.db, w.f, w.t.team.id, 'With text', {
        description: `cc @${handle(w, 'member')}`,
      });
      await run(w);
      expect(await forWho(w, 'member', 'mention')).toMatchObject([
        { issueId: base.id, data: { source: 'description' } },
      ]);

      // Another field changes: nothing. The description changes and keeps the first person: still one.
      await updateIssue(w.db.orm, owner, base.id, { priority: 2 });
      await updateIssue(w.db.orm, owner, base.id, {
        description: `cc @${handle(w, 'member')} and @${handle(w, 'admin')}`,
      });
      await run(w);
      expect(await forWho(w, 'member', 'mention')).toHaveLength(1);
      expect(await forWho(w, 'admin', 'mention')).toHaveLength(1);
    });

    it('a deleted comment makes none', async () => {
      const w = await world('MN7');
      const id = await comments(w, 'owner', `bye @${handle(w, 'member')}`);
      got(await deleteComment(w.db.orm, await actorOf(w.db, w.f, 'owner'), id));
      await run(w);
      expect(await rows(w)).toHaveLength(0);
    });
  });

  describe('assignments and subscriptions', () => {
    it('an assignment notifies the new assignee, not the actor assigning themselves', async () => {
      const w = await world('AS1');
      const owner = await actorOf(w.db, w.f, 'owner');
      await updateIssue(w.db.orm, owner, w.issue.id, { assigneeId: w.f.members.member.id });
      await updateIssue(w.db.orm, owner, w.issue.id, { assigneeId: w.f.members.owner.id });
      await run(w);
      expect(await forWho(w, 'member', 'assigned')).toHaveLength(1);
      expect(await forWho(w, 'owner')).toHaveLength(0);
    });

    it('an issue made with an assignee notifies the assignee', async () => {
      const w = await world('AS2');
      await makeIssue(w.db, w.f, w.t.team.id, 'Assigned at birth', {
        assigneeId: w.f.members.admin.id,
      });
      await run(w);
      expect(await forWho(w, 'admin', 'assigned')).toHaveLength(1);
    });

    it('a subscriber hears about comments and state changes, but not about their own', async () => {
      const w = await world('SB1');
      await subscribe(w, 'member');
      await subscribe(w, 'admin');
      await comments(w, 'admin', 'a remark from the admin');
      await updateIssue(w.db.orm, await actorOf(w.db, w.f, 'owner'), w.issue.id, {
        stateId: w.t.stateId('started'),
      });
      await run(w);

      expect((await forWho(w, 'member', 'subscribed_comment')).map((r) => r.actorId)).toEqual([
        w.f.members.admin.id,
      ]);
      expect(await forWho(w, 'admin', 'subscribed_comment')).toHaveLength(0);
      expect(await forWho(w, 'member', 'subscribed_state')).toHaveLength(1);
      expect(await forWho(w, 'admin', 'subscribed_state')).toHaveLength(1);
      expect((await forWho(w, 'member', 'subscribed_state'))[0]?.data).toEqual({
        stateId: w.t.stateId('started'),
      });
    });

    it('a comment that mentions a subscriber gives them the mention, not a second line', async () => {
      const w = await world('SB2');
      await subscribe(w, 'member');
      await comments(w, 'owner', `@${handle(w, 'member')} please look`);
      await run(w);
      const mine = await forWho(w, 'member');
      expect(mine.map((row) => row.kind)).toEqual(['mention']);
    });

    it('a subscriber who left the team gets none', async () => {
      const w = await world('SB3');
      await subscribe(w, 'member');
      await w.db.orm.update(team).set({ private: true }).where(eq(team.id, w.t.team.id));
      await w.db.orm
        .delete(teamMember)
        .where(
          and(eq(teamMember.teamId, w.t.team.id), eq(teamMember.memberId, w.f.members.member.id)),
        );
      await comments(w, 'owner', 'after they left');
      await run(w);
      expect(await forWho(w, 'member')).toHaveLength(0);
    });

    it("a comment by the subscriber's own account makes none for them", async () => {
      const w = await world('SB4');
      await subscribe(w, 'member');
      await comments(w, 'member', 'my own remark');
      await run(w);
      // The creator of the issue follows it too, and hears about the remark; the commenter does not hear about their own.
      expect(await forWho(w, 'member')).toHaveLength(0);
      expect((await forWho(w, 'owner')).map((row) => row.kind)).toEqual(['subscribed_comment']);
    });

    it('an issue.updated with a null actor and only changes.cycleId (the rollover) makes no notification', async () => {
      const w = await world('SB5');
      await subscribe(w, 'member');
      await w.db.orm.insert(event).values({
        workspaceId: w.f.workspaceId,
        teamId: w.t.team.id,
        type: 'issue.updated',
        version: 1,
        client: 'system',
        actorId: null,
        subjectType: 'issue',
        subjectId: w.issue.id,
        data: {
          identifier: 'SB5-1',
          changes: { cycleId: { before: null, after: crypto.randomUUID() } },
        },
      });
      await run(w);
      expect(await rows(w)).toHaveLength(0);
    });
  });

  describe('privacy of the stored rows', () => {
    it('data holds no title and no comment text, and only the listed keys, for every kind', async () => {
      const w = await world('PRV');
      const owner = await actorOf(w.db, w.f, 'owner');
      const marker = 'ZZ-MARKER-UNIQUE-7731';
      const titled = await makeIssue(w.db, w.f, w.t.team.id, `Title ${marker}`, {
        description: `Text ${marker} @${handle(w, 'admin')}`,
      });
      await w.db.orm.insert(issueSubscriber).values({
        workspaceId: w.f.workspaceId,
        teamId: w.t.team.id,
        issueId: titled.id,
        memberId: w.f.members.guest.id,
      });
      got(
        await createComment(w.db.orm, owner, titled.id, {
          body: `${marker} @${handle(w, 'member')}`,
        }),
      );
      await updateIssue(w.db.orm, owner, titled.id, {
        assigneeId: w.f.members.member.id,
        stateId: w.t.stateId('started'),
      });
      const sent = await send(w, 'owner', ['member'], { title: `Handoff ${marker}`, body: marker });
      await release(w);
      got(
        await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, {
          now: clock(at(100)),
        }),
      );
      got(
        await setRecipientStatus(w.db.orm, await actorOf(w.db, w.f, 'member'), sent.id, 'done', {
          now: clock(at(120)),
        }),
      );
      await run(w);

      const all = await rows(w);
      expect(new Set(all.map((row) => row.kind))).toEqual(new Set(NOTIFICATION_KIND_IDS));
      for (const row of all) {
        const allowed = NOTIFICATION_DATA_KEYS[row.kind as keyof typeof NOTIFICATION_DATA_KEYS];
        expect(Object.keys(row.data).filter((key) => !allowed.includes(key))).toEqual([]);
        expect(JSON.stringify(row)).not.toContain(marker);
      }
    });

    it('every kind has a definition, data keys and defaults', () => {
      for (const kind of NOTIFICATION_KIND_IDS) {
        expect(NOTIFICATION_KINDS[kind].events.length).toBeGreaterThan(0);
        expect(NOTIFICATION_DATA_KEYS[kind]).toBeDefined();
      }
      expect(
        Object.fromEntries(NOTIFICATION_KIND_IDS.map((k) => [k, NOTIFICATION_KINDS[k].defaults])),
      ).toEqual({
        handoff_received: { inApp: true, email: true },
        handoff_done: { inApp: true, email: false },
        handoff_nudged: { inApp: true, email: true },
        mention: { inApp: true, email: true },
        assigned: { inApp: true, email: true },
        subscribed_comment: { inApp: true, email: false },
        subscribed_state: { inApp: true, email: false },
      });
    });

    it('handoff events never carry a team and make notifications only for the parties', async () => {
      const w = await world('PRT');
      const sent = await send(w, 'owner', ['member']);
      await release(w);
      await run(w);
      const events = await w.db.orm
        .select()
        .from(event)
        .where(and(eq(event.workspaceId, w.f.workspaceId), eq(event.subjectType, 'handoff')));
      expect(events.every((row) => row.teamId === null)).toBe(true);
      const parties = new Set([w.f.members.owner.id, w.f.members.member.id]);
      expect(
        (await rows(w)).every((row) => parties.has(row.recipientId) && row.handoffId === sent.id),
      ).toBe(true);
    });
  });
  // The mail queue is written here, in the same transaction as the notification: no mail without a notification, none
  // before a handoff is released, and a second run writes nothing twice.
  describe('email rows', () => {
    const mails = (w: World) =>
      w.db.orm
        .select({ row: emailOutbox, kind: notification.kind, handoffId: notification.handoffId })
        .from(emailOutbox)
        .innerJoin(notification, eq(notification.id, emailOutbox.notificationId))
        .where(eq(emailOutbox.workspaceId, w.f.workspaceId))
        .orderBy(asc(emailOutbox.createdAt), asc(emailOutbox.id));
    const setEmail = (w: World, who: Who, kind: string, email: boolean) =>
      w.db.orm.insert(notificationPreference).values({
        workspaceId: w.f.workspaceId,
        memberId: w.f.members[who].id,
        kind,
        inApp: true,
        email,
      });

    it('no email row exists for an unreleased handoff, and exactly one exists after release', async () => {
      const w = await world('EM1');
      await send(w, 'owner', ['member']);
      await run(w);
      expect(await mails(w)).toHaveLength(0);

      await release(w);
      await run(w);
      const made = await mails(w);
      expect(made).toHaveLength(1);
      expect(made[0]?.kind).toBe('handoff_received');
      expect(made[0]?.row.recipientId).toBe(w.f.members.member.id);
      expect(made[0]?.row.status).toBe('pending');
      expect(made[0]?.row.attempts).toBe(0);
    });

    it('a handoff taken back inside the window makes no notification and no email row', async () => {
      const w = await world('EM2');
      const sent = await send(w, 'owner', ['member']);
      const { undoSend } = await import('../handoffs/send.ts');
      got(
        await undoSend(w.db.orm, await actorOf(w.db, w.f, 'owner'), sent.id, {
          now: clock(at(59)),
        }),
      );
      await release(w);
      await run(w);
      expect(await rows(w)).toHaveLength(0);
      expect(await mails(w)).toHaveLength(0);
    });

    it('a nudge makes one email and the second nudge an hour later makes a second', async () => {
      const w = await world('EM3');
      const sent = await send(w, 'owner', ['member']);
      await release(w);
      const owner = await actorOf(w.db, w.f, 'owner');
      got(
        await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, {
          now: clock(at(100)),
        }),
      );
      await run(w);
      const nudges = async () => (await mails(w)).filter((m) => m.kind === 'handoff_nudged');
      expect(await nudges()).toHaveLength(1);

      got(
        await nudgeHandoff(w.db.orm, owner, sent.id, w.f.members.member.id, {
          now: clock(at(100 + 3600)),
        }),
      );
      await run(w);
      expect(await nudges()).toHaveLength(2);
    });

    it('a recipient with email off for the kind gets a notification and no email row', async () => {
      const w = await world('EM4');
      await setEmail(w, 'member', 'handoff_received', false);
      await send(w, 'owner', ['member', 'admin']);
      await release(w);
      await run(w);
      expect(await forWho(w, 'member', 'handoff_received')).toHaveLength(1);
      expect(await forWho(w, 'admin', 'handoff_received')).toHaveLength(1);
      const made = await mails(w);
      expect(made.map((m) => m.row.recipientId)).toEqual([w.f.members.admin.id]);
    });

    it('a recipient who switched a default-off kind on gets a row for it, and one who did not gets none', async () => {
      const w = await world('EM5');
      await setEmail(w, 'member', 'subscribed_comment', true);
      await subscribe(w, 'member');
      await subscribe(w, 'admin');
      await comments(w, 'owner', 'Hello there');
      await run(w);
      expect((await forWho(w, 'admin', 'subscribed_comment')).length).toBe(1);
      const made = await mails(w);
      expect(made.map((m) => [m.row.recipientId, m.kind])).toEqual([
        [w.f.members.member.id, 'subscribed_comment'],
      ]);
    });

    it('a handoff_done notification makes no email row by default', async () => {
      const w = await world('EM6');
      const sent = await send(w, 'owner', ['member']);
      await release(w);
      const member = await actorOf(w.db, w.f, 'member');
      got(await setRecipientStatus(w.db.orm, member, sent.id, 'done', { now: clock(at(120)) }));
      await run(w);
      expect(await forWho(w, 'owner', 'handoff_done')).toHaveLength(1);
      expect((await mails(w)).filter((m) => m.kind === 'handoff_done')).toHaveLength(0);
    });

    it('the same notification consumed twice makes one email row', async () => {
      const w = await world('EM7');
      await send(w, 'owner', ['member']);
      await release(w);
      await run(w);
      await run(w);
      expect(await mails(w)).toHaveLength(1);

      // A cursor put back to the start reads every event again and still writes nothing twice.
      await w.db.orm
        .update(notificationCursor)
        .set({ lastSeq: 0 })
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId));
      await run(w);
      expect(await rows(w)).toHaveLength(1);
      expect(await mails(w)).toHaveLength(1);
    });

    it('a mail row of a notification that already existed is not made again when a preference changes later', async () => {
      const w = await world('EM8');
      await setEmail(w, 'member', 'handoff_received', false);
      await send(w, 'owner', ['member']);
      await release(w);
      await run(w);
      await w.db.orm
        .update(notificationPreference)
        .set({ email: true })
        .where(eq(notificationPreference.workspaceId, w.f.workspaceId));
      await w.db.orm
        .update(notificationCursor)
        .set({ lastSeq: 0 })
        .where(eq(notificationCursor.workspaceId, w.f.workspaceId));
      await run(w);
      expect(await mails(w)).toHaveLength(0);
    });
  });
});
