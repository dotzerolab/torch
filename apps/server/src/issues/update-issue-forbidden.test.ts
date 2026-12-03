// A guest edits only the issues they created (the rule is `canEditIssue`, read in `lockEditableIssue`). These are the
// real cases: a person who sees the team and may not edit the issue gets 403 `forbidden` and nothing is written, on
// every route that changes an issue. A person who cannot see the team still gets 404, never a 403.
import {
  issue,
  issueLink,
  issueRelation,
  issueSubscriber,
  member as memberTable,
} from '@torch/shared/db/schema';
import { and, eq, or } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment } from '../comments/service.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, freshTeam, makeIssue } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { archiveIssue, unarchiveIssue } from './archive.ts';
import { createIssue } from './create-issue.ts';
import { addLink, removeLink } from './links.ts';
import { addRelation, removeRelation } from './relations.ts';
import { addSubscriber, removeSubscriber } from './subscribers.ts';
import { updateIssue } from './update-issue.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[issues/update-issue-forbidden.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const FORBIDDEN = { ok: false, code: 'forbidden', status: 403 };

describe.skipIf(!databaseUrl)('a guest edits only the issues they created', () => {
  const getDb = useSharedDatabase();
  let counter = 0;

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const t = await freshTeam(
      db,
      f,
      `GU${(++counter).toString(36).toUpperCase().padStart(2, '0')}`,
    );
    const guest = await actorOf(db, f, 'guest');
    const member = await actorOf(db, f, 'member');
    // `theirs` was created by the owner, `mine` by the guest: two issues of one team, one rule between them.
    const theirs = await makeIssue(db, f, t.team.id, 'Theirs', {}, 'owner');
    const mine = await makeIssue(db, f, t.team.id, 'Mine', {}, 'guest');
    const otherMine = await makeIssue(db, f, t.team.id, 'Other mine', {}, 'guest');
    const row = async (id: string) => {
      const [found] = await db.orm.select().from(issue).where(eq(issue.id, id));
      if (!found) throw new Error('issue vanished');
      return found;
    };
    /** Everything a write to the issue could change: the row and its join rows. */
    const snapshot = async (id: string) => ({
      row: await row(id),
      relations: await db.orm
        .select()
        .from(issueRelation)
        .where(or(eq(issueRelation.issueId, id), eq(issueRelation.relatedIssueId, id))),
      links: await db.orm.select().from(issueLink).where(eq(issueLink.issueId, id)),
      subscribers: await db.orm
        .select()
        .from(issueSubscriber)
        .where(eq(issueSubscriber.issueId, id)),
    });
    return { db, f, t, guest, member, theirs, mine, otherMine, row, snapshot };
  }

  it('a guest gets 403 on update, archive, unarchive, a relation added, a relation removed, a link added, a link removed and another person added or removed as subscriber, all on an issue a member created, and the issue is untouched', async () => {
    const w = await world();
    const { db, guest, member, theirs } = w;
    // Join rows that exist already, made by a member, so the removals have something to remove.
    const relation = await addRelation(db.orm, member, theirs.id, {
      relatedIssueId: w.otherMine.id,
      type: 'related',
    });
    const link = await addLink(db.orm, member, theirs.id, { url: 'https://example.test/spec' });
    await addSubscriber(db.orm, member, theirs.id, w.f.members.admin.id);
    if (!relation.ok || !link.ok) throw new Error('setup: join rows refused');
    await archiveIssue(db.orm, member, w.otherMine.id);
    const before = await w.snapshot(theirs.id);

    const answers = {
      update: await updateIssue(db.orm, guest, theirs.id, { title: 'Mine now' }),
      archive: await archiveIssue(db.orm, guest, theirs.id),
      unarchive: await unarchiveIssue(db.orm, guest, theirs.id),
      relationAdded: await addRelation(db.orm, guest, theirs.id, {
        relatedIssueId: w.mine.id,
        type: 'blocks',
      }),
      relationRemoved: await removeRelation(db.orm, guest, theirs.id, relation.value.id),
      linkAdded: await addLink(db.orm, guest, theirs.id, { url: 'https://example.test/guest' }),
      linkRemoved: await removeLink(db.orm, guest, theirs.id, link.value.id),
      subscriberAdded: await addSubscriber(db.orm, guest, theirs.id, member.memberId),
      subscriberRemoved: await removeSubscriber(db.orm, guest, theirs.id, w.f.members.admin.id),
    };

    for (const [name, answer] of Object.entries(answers)) {
      expect(answer, name).toMatchObject(FORBIDDEN);
    }
    expect(await w.snapshot(theirs.id)).toEqual(before);
  });

  it('a guest changes, archives, unarchives, relates and links an issue they created themself', async () => {
    const { db, f, guest, mine, otherMine, row } = await world();

    expect((await updateIssue(db.orm, guest, mine.id, { title: 'Renamed', priority: 2 })).ok).toBe(
      true,
    );
    expect((await row(mine.id)).title).toBe('Renamed');
    const relation = await addRelation(db.orm, guest, mine.id, {
      relatedIssueId: otherMine.id,
      type: 'related',
    });
    expect(relation.ok).toBe(true);
    if (!relation.ok) return;
    expect((await removeRelation(db.orm, guest, mine.id, relation.value.id)).ok).toBe(true);
    const link = await addLink(db.orm, guest, mine.id, { url: 'https://example.test/own' });
    expect(link.ok).toBe(true);
    if (!link.ok) return;
    expect((await removeLink(db.orm, guest, mine.id, link.value.id)).ok).toBe(true);
    expect((await archiveIssue(db.orm, guest, mine.id)).ok).toBe(true);
    expect((await row(mine.id)).archivedAt).not.toBeNull();
    expect((await unarchiveIssue(db.orm, guest, mine.id)).ok).toBe(true);
    expect((await row(mine.id)).archivedAt).toBeNull();
    // Another person as a subscriber of their own issue: a co-member of the team.
    expect((await addSubscriber(db.orm, guest, mine.id, f.members.member.id)).ok).toBe(true);
  });

  it("a guest relates their own issue to an issue a member created, and cannot add the relation from the member's issue", async () => {
    const { db, guest, mine, theirs, snapshot } = await world();

    const added = await addRelation(db.orm, guest, mine.id, {
      relatedIssueId: theirs.id,
      type: 'blocks',
    });
    expect(added.ok).toBe(true);
    // The member's issue gained one related issue and changed in no field.
    const fromTheirs = await snapshot(theirs.id);
    expect(fromTheirs.relations).toHaveLength(1);
    expect(fromTheirs.row.title).toBe('Theirs');

    const refused = await addRelation(db.orm, guest, theirs.id, {
      relatedIssueId: mine.id,
      type: 'related',
    });
    expect(refused).toMatchObject(FORBIDDEN);
    expect((await snapshot(theirs.id)).relations).toHaveLength(1);
  });

  it('a guest follows and unfollows an issue a member created, themself', async () => {
    const { db, guest, theirs, snapshot } = await world();

    expect((await addSubscriber(db.orm, guest, theirs.id, guest.memberId)).ok).toBe(true);
    const followers = async () => (await snapshot(theirs.id)).subscribers.map((s) => s.memberId);
    expect(await followers()).toContain(guest.memberId);
    expect((await removeSubscriber(db.orm, guest, theirs.id, guest.memberId)).ok).toBe(true);
    expect(await followers()).not.toContain(guest.memberId);
  });

  it('a guest creates an issue and can edit it at once', async () => {
    const { db, guest, t } = await world();

    const created = await createIssue(db.orm, guest, { teamId: t.team.id, title: 'From a guest' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.body.issue.creatorId).toBe(guest.memberId);

    const edited = await updateIssue(db.orm, guest, created.body.issue.id, { title: 'Edited' });
    expect(edited.ok).toBe(true);
  });

  it('a member made a guest since the session was resolved gets 403 on the next write to an issue somebody else created and still 200 on one they created', async () => {
    const w = await world();
    const { db, f, member, theirs } = w;
    const mineAsMember = await makeIssue(db, f, w.t.team.id, 'Made as a member', {}, 'member');
    // The actor was loaded while the person was a member; the role changes in the database afterwards.
    expect(member.role).toBe('member');
    expect((await updateIssue(db.orm, member, theirs.id, { title: 'Still a member' })).ok).toBe(
      true,
    );
    await db.orm
      .update(memberTable)
      .set({ role: 'guest' })
      .where(
        and(eq(memberTable.workspaceId, f.workspaceId), eq(memberTable.id, f.members.member.id)),
      );

    const refused = await updateIssue(db.orm, member, theirs.id, { title: 'Not any more' });
    const kept = await updateIssue(db.orm, member, mineAsMember.id, { title: 'Still mine' });

    expect(refused).toMatchObject(FORBIDDEN);
    expect((await w.row(theirs.id)).title).toBe('Still a member');
    expect(kept.ok).toBe(true);
    expect((await w.row(mineAsMember.id)).title).toBe('Still mine');
  });

  it('no update can name creatorId', async () => {
    const { db, guest, member, mine, theirs, row } = await world();

    // The rule trusts `creator_id`: a guest naming themself as the creator of somebody else's issue must fail, and so
    // must anyone changing the creator of their own.
    const grab = await updateIssue(db.orm, guest, theirs.id, {
      title: 'Taken',
      creatorId: guest.memberId,
    } as never);
    const give = await updateIssue(db.orm, guest, mine.id, { creatorId: member.memberId } as never);

    expect(grab).toMatchObject({ ok: false, status: 400 });
    expect(give).toMatchObject({ ok: false, status: 400 });
    expect((await row(theirs.id)).creatorId).toBe(theirs.creatorId);
    expect((await row(mine.id)).creatorId).toBe(guest.memberId);
  });

  it('a guest still creates a comment on any issue of their team', async () => {
    const { db, guest, theirs, mine } = await world();

    const onTheirs = await createComment(db.orm, guest, theirs.id, { body: 'A guest comments' });
    const onMine = await createComment(db.orm, guest, mine.id, { body: 'On my own' });

    expect(onTheirs.ok).toBe(true);
    expect(onMine.ok).toBe(true);
  });

  it('a person who cannot see the team is still 404 on every write, not 403', async () => {
    const { db, f, guest } = await world();
    const opsIssue = f.issues.ops[0];
    if (!opsIssue) throw new Error('fixture has no OPS issue');

    expect(await updateIssue(db.orm, guest, opsIssue.id, { title: 'nope' })).toEqual({
      ok: false,
      code: 'not_found',
      status: 404,
    });
    expect(await archiveIssue(db.orm, guest, opsIssue.id)).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(
      await addLink(db.orm, guest, opsIssue.id, { url: 'https://example.test/x' }),
    ).toMatchObject({ ok: false, status: 404 });
  });
});
