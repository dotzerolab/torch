import { comment, issue, issueActivity, issueRelation } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { archiveIssue } from '../issues/archive.ts';
import { createIssue } from '../issues/create-issue.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { acceptIssue, declineIssue, markDuplicate } from './service.ts';
import { newTriageIssue, personOf, triageTeam } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[triage/service.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

describe.skipIf(!databaseUrl)('the triage actions', () => {
  const getDb = useSharedDatabase();

  const rowOf = async (db: Db, issueId: string) => {
    const [row] = await db.orm.select().from(issue).where(eq(issue.id, issueId));
    if (!row) throw new Error('no such issue');
    return row;
  };
  const stateHistory = (db: Db, issueId: string) =>
    db.orm
      .select()
      .from(issueActivity)
      .where(and(eq(issueActivity.issueId, issueId), eq(issueActivity.field, 'stateId')));
  const ok = <T extends { ok: boolean }>(result: T) => {
    if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result)}`);
    return result as Extract<T, { ok: true }>;
  };
  const refused = <T extends { ok: boolean }>(result: T) => {
    if (result.ok) throw new Error('expected a refusal');
    return result as Extract<T, { ok: false }>;
  };

  async function setup(opts: Parameters<typeof triageTeam>[3] = {}) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await triageTeam(
      db,
      f,
      `T${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
      opts,
    );
    const issueId = await newTriageIssue(
      db,
      f,
      t.team.id,
      'Reported from outside',
      opts.roles && !opts.roles.includes('guest') ? 'owner' : 'guest',
    );
    return { db, f, t, issueId };
  }

  it('accept moves the issue out of triage; history names the member and the client', async () => {
    const { db, f, t, issueId } = await setup();
    const member = await personOf(db, f, 'member', 'mcp');
    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('triage'));

    const result = ok(await acceptIssue(db.orm, member, issueId, {}));

    const row = await rowOf(db, issueId);
    expect(row.stateId).toBe(t.stateId('unstarted'));
    expect(row.creatorId).toBe(f.members.guest.id);
    expect(typeof result.txid).toBe('number');
    const history = await stateHistory(db, issueId);
    expect(history.filter((entry) => entry.actorId === member.memberId)).toEqual([
      expect.objectContaining({
        client: 'mcp',
        type: 'issue.field_changed',
        fromValue: t.stateId('triage'),
        toValue: t.stateId('unstarted'),
      }),
    ]);
  });

  it('accept takes a state and an assignee when given; without an unstarted state it uses the backlog', async () => {
    const { db, f, t, issueId } = await setup();
    const admin = await personOf(db, f, 'admin');
    ok(
      await acceptIssue(db.orm, admin, issueId, {
        stateId: t.stateId('started'),
        assigneeId: f.members.member.id,
      }),
    );
    const row = await rowOf(db, issueId);
    expect(row.stateId).toBe(t.stateId('started'));
    expect(row.assigneeId).toBe(f.members.member.id);

    const bare = await setup({ without: ['unstarted'] });
    ok(await acceptIssue(bare.db.orm, await personOf(bare.db, bare.f, 'member'), bare.issueId, {}));
    expect((await rowOf(bare.db, bare.issueId)).stateId).toBe(bare.t.stateId('backlog'));
  });

  it('accept does not move an issue into a triage state, and a bad assignee is refused', async () => {
    const { db, f, t, issueId } = await setup({ private: true, roles: ['owner', 'member'] });
    const member = await personOf(db, f, 'member');
    expect(
      refused(await acceptIssue(db.orm, member, issueId, { stateId: t.stateId('triage') })).code,
    ).toBe('invalid_state');
    expect(
      refused(await acceptIssue(db.orm, member, issueId, { assigneeId: f.members.admin.id })).code,
    ).toBe('invalid_assignee');
    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('triage'));
  });

  it('decline cancels the issue and writes the comment when one is given', async () => {
    const { db, f, t, issueId } = await setup();
    const member = await personOf(db, f, 'member');

    ok(await declineIssue(db.orm, member, issueId, { comment: 'Not something we will do.' }));

    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('canceled'));
    const comments = await db.orm.select().from(comment).where(eq(comment.issueId, issueId));
    expect(comments).toEqual([
      expect.objectContaining({ body: 'Not something we will do.', authorId: member.memberId }),
    ]);

    const other = await newTriageIssue(db, f, t.team.id, 'Another');
    ok(await declineIssue(db.orm, member, other, {}));
    expect(await db.orm.select().from(comment).where(eq(comment.issueId, other))).toEqual([]);
    expect((await rowOf(db, other)).stateId).toBe(t.stateId('canceled'));
  });

  it('duplicate relates the issue to the other one and cancels it, also across visible teams', async () => {
    const { db, f, t, issueId } = await setup();
    const other = await triageTeam(
      db,
      f,
      `D${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      {
        triage: false,
      },
    );
    const target = ok(
      await createIssue(db.orm, await personOf(db, f, 'member'), {
        teamId: other.team.id,
        title: 'The original',
      }),
    ).body.issue.id;
    const admin = await personOf(db, f, 'admin');

    ok(await markDuplicate(db.orm, admin, issueId, { duplicateOfIssueId: target }));

    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('canceled'));
    const relations = await db.orm
      .select()
      .from(issueRelation)
      .where(eq(issueRelation.workspaceId, f.workspaceId));
    const mine = relations.filter(
      (row) => row.issueId === issueId || row.relatedIssueId === issueId,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: 'duplicate' });
  });

  it('duplicate of an issue in a team the actor cannot see is 404 and changes nothing', async () => {
    const { db, f, t, issueId } = await setup();
    const hidden = await triageTeam(
      db,
      f,
      `H${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      {
        triage: false,
        private: true,
        roles: ['owner'],
      },
    );
    const target = ok(
      await createIssue(db.orm, await personOf(db, f, 'owner'), {
        teamId: hidden.team.id,
        title: 'Hidden original',
      }),
    ).body.issue.id;
    const member = await personOf(db, f, 'member');

    const failure = refused(
      await markDuplicate(db.orm, member, issueId, { duplicateOfIssueId: target }),
    );

    expect([failure.status, failure.code]).toEqual([404, 'not_found']);
    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('triage'));
    const none = await db.orm
      .select()
      .from(issueRelation)
      .where(eq(issueRelation.relatedIssueId, target));
    expect(none).toEqual([]);
  });

  it('an issue cannot be the duplicate of itself', async () => {
    const { db, f, issueId } = await setup();
    const failure = refused(
      await markDuplicate(db.orm, await personOf(db, f, 'member'), issueId, {
        duplicateOfIssueId: issueId,
      }),
    );
    expect(failure.code).toBe('invalid_reference');
  });

  it('a guest gets 403, and so does an outsider who sees nothing: 404', async () => {
    const { db, f, issueId } = await setup();
    const guest = await personOf(db, f, 'guest');
    for (const result of [
      await acceptIssue(db.orm, guest, issueId, {}),
      await declineIssue(db.orm, guest, issueId, {}),
      await markDuplicate(db.orm, guest, issueId, { duplicateOfIssueId: issueId }),
    ]) {
      const failure = refused(result);
      expect([failure.status, failure.code]).toEqual([403, 'forbidden']);
    }
    const hidden = await setup({ private: true, roles: ['owner'] });
    const failure = refused(
      await acceptIssue(
        hidden.db.orm,
        await personOf(hidden.db, hidden.f, 'member'),
        hidden.issueId,
        {},
      ),
    );
    expect([failure.status, failure.code]).toEqual([404, 'not_found']);
  });

  it('acting on an issue that is not in triage is 409 not_in_triage', async () => {
    const { db, f, t, issueId } = await setup();
    const member = await personOf(db, f, 'member');
    ok(await acceptIssue(db.orm, member, issueId, {}));

    for (const result of [
      await acceptIssue(db.orm, member, issueId, {}),
      await declineIssue(db.orm, member, issueId, { comment: 'late' }),
      await markDuplicate(db.orm, member, issueId, { duplicateOfIssueId: issueId }),
    ]) {
      const failure = refused(result);
      expect([failure.status, failure.code]).toEqual([409, 'not_in_triage']);
    }
    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('unstarted'));
    expect(await db.orm.select().from(comment).where(eq(comment.issueId, issueId))).toEqual([]);
  });

  it('an archived issue is refused with 409 issue_archived', async () => {
    const { db, f, issueId } = await setup();
    const member = await personOf(db, f, 'member');
    ok(await archiveIssue(db.orm, member, issueId));
    const failure = refused(await acceptIssue(db.orm, member, issueId, {}));
    expect([failure.status, failure.code]).toEqual([409, 'issue_archived']);
  });

  it('replay with the same Idempotency-Key returns the first answer and writes nothing more', async () => {
    const { db, f, issueId } = await setup();
    const member = await personOf(db, f, 'member');
    const key = `k-${issueId}`;

    const first = ok(
      await declineIssue(db.orm, member, issueId, { comment: 'Once' }, { idempotencyKey: key }),
    );
    const again = ok(
      await declineIssue(db.orm, member, issueId, { comment: 'Once' }, { idempotencyKey: key }),
    );

    expect(first.replayed).toBeUndefined();
    expect(again.replayed).toBe(true);
    expect(again.txid).toBe(first.txid);
    expect(await db.orm.select().from(comment).where(eq(comment.issueId, issueId))).toHaveLength(1);
    expect(await stateHistory(db, issueId)).toHaveLength(1);

    const reused = refused(
      await declineIssue(db.orm, member, issueId, { comment: 'Other' }, { idempotencyKey: key }),
    );
    expect(reused.code).toBe('idempotency_key_reused');
  });

  it('a team that lost its canceled state: decline and duplicate are 409 no_target_state and write nothing', async () => {
    const { db, f, t, issueId } = await setup({ without: ['canceled'] });
    const member = await personOf(db, f, 'member');
    const peer = await newTriageIssue(db, f, t.team.id, 'Peer');

    const declined = refused(await declineIssue(db.orm, member, issueId, { comment: 'No' }));
    const duplicated = refused(
      await markDuplicate(db.orm, member, issueId, { duplicateOfIssueId: peer }),
    );

    expect([declined.status, declined.code]).toEqual([409, 'no_target_state']);
    expect([duplicated.status, duplicated.code]).toEqual([409, 'no_target_state']);
    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('triage'));
    expect(await db.orm.select().from(comment).where(eq(comment.issueId, issueId))).toEqual([]);
    expect(
      await db.orm.select().from(issueRelation).where(eq(issueRelation.issueId, issueId)),
    ).toEqual([]);
  });

  it('accept with neither an unstarted nor a backlog state is 409 no_target_state', async () => {
    const { db, f, t, issueId } = await setup({ without: ['unstarted', 'backlog'] });
    const failure = refused(
      await acceptIssue(db.orm, await personOf(db, f, 'member'), issueId, {}),
    );
    expect([failure.status, failure.code]).toEqual([409, 'no_target_state']);
    expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('triage'));
  });

  describe('duplicate, step by step', () => {
    it('a relation left by an earlier try does not stop the retry: it finishes the state change', async () => {
      const { db, f, t, issueId } = await setup();
      const member = await personOf(db, f, 'member');
      const original = await newTriageIssue(db, f, t.team.id, 'Original');
      // The first step of an earlier try: the relation is there, the issue is still in triage.
      await db.orm.insert(issueRelation).values({
        workspaceId: f.workspaceId,
        teamId: t.team.id,
        issueId,
        relatedTeamId: t.team.id,
        relatedIssueId: original,
        type: 'duplicate',
        createdBy: member.memberId,
      });

      ok(await markDuplicate(db.orm, member, issueId, { duplicateOfIssueId: original }));

      expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('canceled'));
      const rows = await db.orm
        .select()
        .from(issueRelation)
        .where(eq(issueRelation.issueId, issueId));
      expect(rows).toHaveLength(1);
    });

    it('a failure of the state change leaves the issue in triage with no relation; the retry finishes it', async () => {
      const { db, f, t, issueId } = await setup();
      const member = await personOf(db, f, 'member');
      const original = await newTriageIssue(db, f, t.team.id, 'Original');
      const canceled = t.stateId('canceled');
      // A trigger that refuses the move to this team's canceled state, for this test's rows only.
      const suffix = issueId.replaceAll('-', '');
      await db.pool.query(`
        create function pg_temp_fail_${suffix}() returns trigger language plpgsql as $$
        begin raise exception 'forced failure of the state change'; end $$`);
      await db.pool.query(`
        create trigger fail_${suffix} before update of state_id on issue
        for each row when (new.id = '${issueId}' and new.state_id = '${canceled}')
        execute function pg_temp_fail_${suffix}()`);
      try {
        await expect(
          markDuplicate(db.orm, member, issueId, { duplicateOfIssueId: original }),
        ).rejects.toThrow();

        expect((await rowOf(db, issueId)).stateId).toBe(t.stateId('triage'));
        expect(
          await db.orm.select().from(issueRelation).where(eq(issueRelation.issueId, issueId)),
        ).toEqual([]);
      } finally {
        await db.pool.query(`drop trigger fail_${suffix} on issue`);
        await db.pool.query(`drop function pg_temp_fail_${suffix}()`);
      }

      ok(await markDuplicate(db.orm, member, issueId, { duplicateOfIssueId: original }));
      expect((await rowOf(db, issueId)).stateId).toBe(canceled);
      expect(
        await db.orm.select().from(issueRelation).where(eq(issueRelation.issueId, issueId)),
      ).toHaveLength(1);
    });
  });

  it('two accepts at once: one wins, the other gets 409', async () => {
    const { db, f, issueId } = await setup();
    const member = await personOf(db, f, 'member');
    const admin = await personOf(db, f, 'admin');

    const results = await Promise.all([
      acceptIssue(db.orm, member, issueId, {}),
      acceptIssue(db.orm, admin, issueId, {}),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(
      results.filter((result) => !result.ok).map((result) => !result.ok && result.code),
    ).toEqual(['not_in_triage']);
    expect(await stateHistory(db, issueId)).toHaveLength(1);
  });
});
