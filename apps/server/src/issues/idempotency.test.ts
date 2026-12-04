import {
  event,
  idempotencyKey,
  issue,
  issueActivity,
  issueLink,
  issueRelation,
  issueSubscriber,
  member as memberTable,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { archiveIssue, unarchiveIssue } from './archive.ts';
import { addLink, removeLink } from './links.ts';
import { addRelation, removeRelation } from './relations.ts';
import { addSubscriber, removeSubscriber } from './subscribers.ts';
import { updateIssue } from './update-issue.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[issues/idempotency.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

/** The success of a call, or a test failure that names the refusal. */
function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

/** The refusal of a call, or a test failure when it succeeded. */
function refused<T extends { ok: boolean }>(result: T): { status: number; code: string } {
  if (result.ok) throw new Error('expected a refusal, the call succeeded');
  return result as unknown as { status: number; code: string };
}

describe.skipIf(!databaseUrl)('idempotent edits and deletes', () => {
  const getDb = useSharedDatabase();
  let counter = 0;

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(
      db,
      f,
      `ID${(++counter).toString(36).toUpperCase().padStart(3, '0')}`,
    );
    const first = await makeIssue(db, f, t.team.id, 'First');
    const second = await makeIssue(db, f, t.team.id, 'Second');
    const as = (who: Who) => actorOf(db, f, who);
    const activityOf = async (issueId: string) =>
      (await db.orm.select().from(issueActivity).where(eq(issueActivity.issueId, issueId))).length;
    const eventsOf = async (issueId: string) =>
      (await db.orm.select().from(event).where(eq(event.subjectId, issueId))).length;
    return { db, f, t, first, second, as, activityOf, eventsOf };
  }

  describe('PATCH an issue', () => {
    it('a replay writes one activity row and one event, and answers the same txid', async () => {
      const { db, first, as, activityOf, eventsOf } = await world();
      const actor = await as('member');
      const before = { activity: await activityOf(first.id), events: await eventsOf(first.id) };

      const one = got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-1' }),
      );
      const two = got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-1' }),
      );

      expect(one.replayed).toBeFalsy();
      expect(two.replayed).toBe(true);
      expect(two.txid).toBe(one.txid);
      expect(await activityOf(first.id)).toBe(before.activity + 1);
      expect(await eventsOf(first.id)).toBe(before.events + 1);
    });

    it('a replay does not apply a change made in between: the issue keeps what somebody else set', async () => {
      const { db, first, as } = await world();
      const actor = await as('member');

      got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-2' }),
      );
      got(await updateIssue(db.orm, await as('admin'), first.id, { priority: 1 }));
      got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-2' }),
      );

      const [row] = await db.orm.select().from(issue).where(eq(issue.id, first.id));
      expect(row?.priority).toBe(1);
    });

    it('the same key with another body is 422 and changes nothing', async () => {
      const { db, first, as } = await world();
      const actor = await as('member');
      got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-3' }),
      );

      const other = await updateIssue(
        db.orm,
        actor,
        first.id,
        { priority: 2 },
        { idempotencyKey: 'patch-3' },
      );

      expect(refused(other)).toMatchObject({ status: 422, code: 'idempotency_key_reused' });
      const [row] = await db.orm.select().from(issue).where(eq(issue.id, first.id));
      expect(row?.priority).toBe(3);
    });

    it('the same key on another issue is 422: the key names one operation', async () => {
      const { db, first, second, as } = await world();
      const actor = await as('member');
      got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-4' }),
      );

      const result = await updateIssue(
        db.orm,
        actor,
        second.id,
        { priority: 3 },
        { idempotencyKey: 'patch-4' },
      );

      expect(refused(result)).toMatchObject({ status: 422, code: 'idempotency_key_reused' });
    });

    it('the key of another person is separate', async () => {
      const { db, first, as, activityOf } = await world();
      const before = await activityOf(first.id);

      got(
        await updateIssue(
          db.orm,
          await as('member'),
          first.id,
          { priority: 3 },
          { idempotencyKey: 'shared-key' },
        ),
      );
      const byAdmin = got(
        await updateIssue(
          db.orm,
          await as('admin'),
          first.id,
          { priority: 2 },
          { idempotencyKey: 'shared-key' },
        ),
      );

      expect(byAdmin.replayed).toBeFalsy();
      expect(await activityOf(first.id)).toBe(before + 2);
    });

    it('without a key every call writes, as before', async () => {
      const { db, first, as, activityOf } = await world();
      const actor = await as('member');
      const before = await activityOf(first.id);

      got(await updateIssue(db.orm, actor, first.id, { priority: 3 }));
      got(await updateIssue(db.orm, actor, first.id, { priority: 2 }));

      expect(await activityOf(first.id)).toBe(before + 2);
      const keys = await db.orm
        .select()
        .from(idempotencyKey)
        .where(eq(idempotencyKey.workspaceId, actor.workspaceId));
      expect(keys).toEqual([]);
    });

    it('a refused request does not keep its key: the retry with the same key runs', async () => {
      const { db, first, as } = await world();
      const actor = await as('member');

      const bad = await updateIssue(
        db.orm,
        actor,
        first.id,
        { stateId: crypto.randomUUID() },
        { idempotencyKey: 'patch-5' },
      );
      const kept = await db.orm
        .select()
        .from(idempotencyKey)
        .where(eq(idempotencyKey.workspaceId, actor.workspaceId));
      const retry = got(
        await updateIssue(db.orm, actor, first.id, { priority: 2 }, { idempotencyKey: 'patch-5' }),
      );

      expect(refused(bad).status).toBe(400);
      expect(kept).toEqual([]);
      expect(retry.replayed).toBeFalsy();
    });

    it('a replay by somebody who can no longer see the issue is 404, not the stored answer', async () => {
      const { db, f, t, as } = await world();
      const actor = await as('guest');
      // An issue the guest created themself: a guest edits no other.
      const first = await makeIssue(db, f, t.team.id, 'Guest issue', {}, 'guest');
      got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-6' }),
      );
      await db.orm
        .delete(teamMember)
        .where(and(eq(teamMember.teamId, t.team.id), eq(teamMember.memberId, f.members.guest.id)));

      const replay = await updateIssue(
        db.orm,
        actor,
        first.id,
        { priority: 3 },
        { idempotencyKey: 'patch-6' },
      );

      expect(refused(replay).status).toBe(404);
    });

    it('a replay by somebody who still sees the issue but can no longer edit it is 403, not the stored answer', async () => {
      const { db, f, first, as } = await world();
      const actor = await as('member');
      got(
        await updateIssue(db.orm, actor, first.id, { priority: 3 }, { idempotencyKey: 'patch-7' }),
      );
      // The member is made a guest; the issue was created by the owner, so the guest may read it and no longer edit it.
      await db.orm
        .update(memberTable)
        .set({ role: 'guest' })
        .where(and(eq(memberTable.workspaceId, f.workspaceId), eq(memberTable.id, actor.memberId)));

      const replay = await updateIssue(
        db.orm,
        actor,
        first.id,
        { priority: 3 },
        { idempotencyKey: 'patch-7' },
      );

      expect(refused(replay).status).toBe(403);
    });

    it('a replay of an edit of an issue the person created themself is still the stored answer after they became a guest', async () => {
      const { db, f, t, as } = await world();
      const actor = await as('member');
      const mine = await makeIssue(db, f, t.team.id, 'Mine', {}, 'member');
      const stored = got(
        await updateIssue(db.orm, actor, mine.id, { priority: 2 }, { idempotencyKey: 'patch-8' }),
      );
      await db.orm
        .update(memberTable)
        .set({ role: 'guest' })
        .where(and(eq(memberTable.workspaceId, f.workspaceId), eq(memberTable.id, actor.memberId)));

      const replay = got(
        await updateIssue(db.orm, actor, mine.id, { priority: 2 }, { idempotencyKey: 'patch-8' }),
      );

      expect(replay.replayed).toBe(true);
      expect(replay.txid).toBe(stored.txid);
    });

    it('two requests with the same key at once make one change', async () => {
      const { db, first, as, activityOf } = await world();
      const actor = await as('member');
      const before = await activityOf(first.id);

      const results = await Promise.all(
        [1, 2, 3].map(() =>
          updateIssue(db.orm, actor, first.id, { priority: 4 }, { idempotencyKey: 'race-1' }),
        ),
      );

      const answers = results.map((result) => got(result));
      expect(new Set(answers.map((answer) => answer.txid)).size).toBe(1);
      expect(answers.filter((answer) => answer.replayed).length).toBe(2);
      expect(await activityOf(first.id)).toBe(before + 1);
    });
  });

  describe('archive and unarchive', () => {
    it('a replay answers the first txid and records nothing', async () => {
      const { db, first, as, activityOf } = await world();
      const actor = await as('member');
      const before = await activityOf(first.id);

      const one = got(await archiveIssue(db.orm, actor, first.id, { idempotencyKey: 'arch-1' }));
      const two = got(await archiveIssue(db.orm, actor, first.id, { idempotencyKey: 'arch-1' }));

      expect(two.replayed).toBe(true);
      expect(two.txid).toBe(one.txid);
      expect(await activityOf(first.id)).toBe(before + 1);
    });

    it('the key of an archive is not valid for the unarchive of the same issue', async () => {
      const { db, first, as } = await world();
      const actor = await as('member');
      got(await archiveIssue(db.orm, actor, first.id, { idempotencyKey: 'arch-2' }));

      const result = await unarchiveIssue(db.orm, actor, first.id, { idempotencyKey: 'arch-2' });

      expect(refused(result)).toMatchObject({ status: 422, code: 'idempotency_key_reused' });
    });
  });

  describe('relations, links and subscribers', () => {
    it('adding a relation twice with one key makes one relation and answers it again', async () => {
      const { db, f, first, second, as, activityOf } = await world();
      const actor = await as('member');
      const before = await activityOf(first.id);

      const one = got(
        await addRelation(
          db.orm,
          actor,
          first.id,
          { relatedIssueId: second.id, type: 'blocks' },
          { idempotencyKey: 'rel-1' },
        ),
      );
      const two = got(
        await addRelation(
          db.orm,
          actor,
          first.id,
          { relatedIssueId: second.id, type: 'blocks' },
          { idempotencyKey: 'rel-1' },
        ),
      );

      expect(two.replayed).toBe(true);
      expect(two.value).toEqual(one.value);
      expect(two.txid).toBe(one.txid);
      const rows = await db.orm
        .select()
        .from(issueRelation)
        .where(eq(issueRelation.workspaceId, f.workspaceId));
      expect(rows).toHaveLength(1);
      expect(await activityOf(first.id)).toBe(before + 1);
    });

    it('delete relation replay answers the first result, not 404', async () => {
      const { db, first, second, as } = await world();
      const actor = await as('member');
      const added = got(
        await addRelation(db.orm, actor, first.id, { relatedIssueId: second.id, type: 'related' }),
      );
      const relationId = added.value.id;

      const one = got(
        await removeRelation(db.orm, actor, first.id, relationId, { idempotencyKey: 'rel-2' }),
      );
      const two = got(
        await removeRelation(db.orm, actor, first.id, relationId, { idempotencyKey: 'rel-2' }),
      );

      expect(two.replayed).toBe(true);
      expect(two.txid).toBe(one.txid);
    });

    it('delete relation without a key is still 404 the second time', async () => {
      const { db, first, second, as } = await world();
      const actor = await as('member');
      const added = got(
        await addRelation(db.orm, actor, first.id, { relatedIssueId: second.id, type: 'related' }),
      );

      got(await removeRelation(db.orm, actor, first.id, added.value.id));
      const again = await removeRelation(db.orm, actor, first.id, added.value.id);

      expect(refused(again).status).toBe(404);
    });

    it('a link is added once and its delete replays', async () => {
      const { db, f, first, as, activityOf } = await world();
      const actor = await as('member');
      const before = await activityOf(first.id);

      const one = got(
        await addLink(
          db.orm,
          actor,
          first.id,
          { url: 'https://example.test/spec' },
          { idempotencyKey: 'link-1' },
        ),
      );
      const two = got(
        await addLink(
          db.orm,
          actor,
          first.id,
          { url: 'https://example.test/spec' },
          { idempotencyKey: 'link-1' },
        ),
      );
      const gone = got(
        await removeLink(db.orm, actor, first.id, one.value.id, { idempotencyKey: 'link-2' }),
      );
      const goneAgain = got(
        await removeLink(db.orm, actor, first.id, one.value.id, { idempotencyKey: 'link-2' }),
      );

      expect(two.value).toEqual(one.value);
      expect(goneAgain.replayed).toBe(true);
      expect(goneAgain.txid).toBe(gone.txid);
      const rows = await db.orm
        .select()
        .from(issueLink)
        .where(eq(issueLink.workspaceId, f.workspaceId));
      expect(rows).toEqual([]);
      expect(await activityOf(first.id)).toBe(before + 2);
    });

    it('subscribing and unsubscribing replay: one row, one activity each', async () => {
      const { db, f, first, as, activityOf } = await world();
      const actor = await as('member');
      const before = await activityOf(first.id);

      got(
        await addSubscriber(db.orm, actor, first.id, actor.memberId, { idempotencyKey: 'sub-1' }),
      );
      const again = got(
        await addSubscriber(db.orm, actor, first.id, actor.memberId, { idempotencyKey: 'sub-1' }),
      );
      const afterAdd = await db.orm
        .select()
        .from(issueSubscriber)
        .where(
          and(eq(issueSubscriber.issueId, first.id), eq(issueSubscriber.memberId, actor.memberId)),
        );
      const removed = got(
        await removeSubscriber(db.orm, actor, first.id, actor.memberId, {
          idempotencyKey: 'sub-2',
        }),
      );
      const removedAgain = got(
        await removeSubscriber(db.orm, actor, first.id, actor.memberId, {
          idempotencyKey: 'sub-2',
        }),
      );

      expect(again.replayed).toBe(true);
      expect(afterAdd).toHaveLength(1);
      expect(removedAgain.replayed).toBe(true);
      expect(removedAgain.txid).toBe(removed.txid);
      expect(await activityOf(first.id)).toBe(before + 2);
      expect(f.workspaceId).toBe(actor.workspaceId);
    });

    it('a refused relation does not keep its key', async () => {
      const { db, first, as } = await world();
      const actor = await as('member');

      const bad = await addRelation(
        db.orm,
        actor,
        first.id,
        { relatedIssueId: crypto.randomUUID(), type: 'blocks' },
        { idempotencyKey: 'rel-3' },
      );

      expect(refused(bad).status).toBe(404);
      const keys = await db.orm
        .select()
        .from(idempotencyKey)
        .where(eq(idempotencyKey.workspaceId, actor.workspaceId));
      expect(keys).toEqual([]);
    });
  });
});
