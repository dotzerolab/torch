// The promise that nobody gets a mail or a notification from an import, run with the real consumer, the real mail
// dispatcher, the real cycle scheduler and the real feed of the integrators, on a clock that moves.
import { loadBrand } from '@torch/shared/brand';
import {
  cycle,
  emailOutbox,
  event,
  issue,
  issueSubscriber,
  notification,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment } from '../../comments/service.ts';
import { tickCycles } from '../../cycles/tick.ts';
import { dispatchDue } from '../../email/dispatch.ts';
import { readEvents } from '../../events/read.ts';
import { createIssue } from '../../issues/create-issue.ts';
import { createMemoryMailer } from '../../mail/mailer.ts';
import { consumeWorkspace } from '../../notifications/consume.ts';
import { actorOf } from '../../test/issue-helpers.ts';
import { importWorld, patchStaged, type World } from '../../test/linear/write-run.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { shapeFeed, V1_EVENT_TYPES } from '../../v1/feed.ts';
import { createClosePhase } from './close.ts';
import { writePhase } from './phase.ts';
import { publishPhase } from './publish.ts';

const databaseUrl = process.env.DATABASE_URL;
const brand = loadBrand({});

describe.skipIf(!databaseUrl)('an import is silent (Postgres)', () => {
  const database = useSharedDatabase();

  /** Everything that could tell somebody something, run after each step on a clock that moves a day at a time. */
  async function listenAfter(world: World, days: number) {
    const { orm } = world.db;
    const mailer = createMemoryMailer();
    await consumeWorkspace(orm, world.workspaceId, { log: () => {} });
    await dispatchDue(orm, mailer, {
      brand,
      appUrl: 'https://app.example.test',
      workspaceId: world.workspaceId,
      now: () => new Date(Date.parse('2025-03-03T09:00:00Z') + days * 86_400_000),
      log: () => {},
    });
    await tickCycles(orm, new Date(Date.parse('2025-03-03T09:00:00Z') + days * 86_400_000), {
      teamIds: undefined,
      log: () => {},
    });
    return mailer.sent.length;
  }

  const counts = async (world: World) => {
    const { orm } = world.db;
    const w = world.workspaceId;
    const n = async (table: typeof notification | typeof emailOutbox) =>
      (await orm.select().from(table).where(eq(table.workspaceId, w))).length;
    return {
      notifications: await n(notification),
      outbox: await n(emailOutbox),
      events: (await orm.select().from(event).where(eq(event.workspaceId, w))).length,
    };
  };

  async function finish(world: World, runId: string, options = world.options) {
    await world.run(writePhase, {}, runId, options);
    await world.run(publishPhase, {}, runId, options);
    await world.run(createClosePhase(), {}, runId, options);
  }

  it('a whole import and a second, changed one: no mail, no notification, one event per changed team', async () => {
    const world = await importWorld(database());
    const { orm } = world.db;
    const w = world.workspaceId;
    const before = await counts(world);
    let mails = 0;

    const first = await world.confirmed();
    await world.run(writePhase, {}, first.runId, first.options);
    const cycleState = async () =>
      JSON.stringify(
        await orm
          .select({ id: cycle.id, s: cycle.startedAt, c: cycle.completedAt, e: cycle.endsAt })
          .from(cycle)
          .where(eq(cycle.workspaceId, w))
          .orderBy(cycle.id),
      );
    const cyclesWritten = await cycleState();
    for (const day of [0, 40, 400]) mails += await listenAfter(world, day);
    await world.run(publishPhase, {}, first.runId, first.options);
    for (const day of [0, 40, 400]) mails += await listenAfter(world, day);
    await world.run(createClosePhase(), {}, first.runId, first.options);
    for (const day of [0, 40, 400]) mails += await listenAfter(world, day);

    const afterFirst = await counts(world);
    expect(afterFirst.notifications).toBe(before.notifications);
    expect(afterFirst.outbox).toBe(before.outbox);
    expect(mails).toBe(0);
    // One event per team that changed, written by the close, of the kind nobody is told about.
    const added = await orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, w), eq(event.type, 'import.completed')));
    expect(added).toHaveLength(4);
    expect(afterFirst.events - before.events).toBe(4);
    expect(added.every((e) => e.client === 'import' && e.subjectType === 'team')).toBe(true);
    expect(new Set(added.map((e) => e.teamId)).size).toBe(4);
    const eng = added.find((e) => e.teamId === world.id('team', 'team-eng'));
    expect(eng?.data).toMatchObject({ source: 'linear', runId: first.runId });
    expect(Number(eng?.data.created ?? 0)).toBeGreaterThan(10);

    // The feed of the integrators lists nothing of it, for anybody.
    const feed = await readEvents(orm, await actorOf(world.db, world.staged.run.fixture, 'owner'), {
      limit: 100,
      types: [...V1_EVENT_TYPES],
      shape: shapeFeed,
    });
    expect(feed.ok).toBe(true);
    if (feed.ok) expect(feed.value.events.filter((e) => e.type.startsWith('import.'))).toEqual([]);

    // No cycle was started, closed or rolled over: the held teams are left alone by the scheduler.
    expect(await cycleState()).toBe(cyclesWritten);
    const types = (
      await orm.select({ t: event.type }).from(event).where(eq(event.workspaceId, w))
    ).map((r) => r.t);
    expect(types.filter((t) => t.startsWith('cycle.'))).toEqual([]);

    // A second run, with changes on both sides: still nobody hears of it; the teams that changed get one event each.
    const second = await world.confirmed();
    await patchStaged(orm, second.runId, 'issue', 'iss-eng-2', { title: 'Retitled in the source' });
    await orm
      .update(issue)
      .set({ title: 'Retitled here' })
      .where(eq(issue.id, world.id('issue', 'iss-eng-3')));
    await finish(world, second.runId, second.options);
    for (const day of [0, 40, 400]) mails += await listenAfter(world, day);
    const afterSecond = await counts(world);
    expect(afterSecond.notifications).toBe(before.notifications);
    expect(afterSecond.outbox).toBe(before.outbox);
    expect(mails).toBe(0);
    const total = await orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, w), eq(event.type, 'import.completed')));
    // Only ENG changed in the second run.
    expect(total.length - added.length).toBe(1);
  }, 240_000);

  it('a held team takes no new issue', async () => {
    const world = await importWorld(database());
    const run = await world.confirmed();
    await world.run(writePhase, {}, run.runId, run.options);
    await world.run(publishPhase, {}, run.runId, run.options);
    const owner = await actorOf(world.db, world.staged.run.fixture, 'owner');
    const made = await createIssue(world.db.orm, owner, {
      teamId: world.id('team', 'team-eng'),
      title: 'Taking a number of the source',
    });
    expect(made.ok).toBe(false);
  }, 240_000);

  it('one comment written by a person on an imported issue notifies its subscribers, except one who cannot see the private team', async () => {
    const world = await importWorld(database(), { options: { privateTeamIds: ['team-eng'] } });
    const { orm } = world.db;
    const fixture = world.staged.run.fixture;
    const run = await world.confirmed();
    await finish(world, run.runId, run.options);
    const eng = world.id('team', 'team-eng');
    const target = world.id('issue', 'iss-eng-1');
    // Mara is in the team (she is the matched member); the admin was put in it by hand; the owner is not.
    await orm
      .insert(teamMember)
      .values({ workspaceId: world.workspaceId, teamId: eng, memberId: fixture.members.admin.id })
      .onConflictDoNothing();
    for (const who of ['admin', 'owner'] as const)
      await orm
        .insert(issueSubscriber)
        .values({
          workspaceId: world.workspaceId,
          teamId: eng,
          issueId: target,
          memberId: fixture.members[who].id,
        })
        .onConflictDoNothing();
    const author = await actorOf(world.db, fixture, 'member');
    const made = await createComment(orm, author, target, { body: 'Thoughts?' });
    expect(made.ok).toBe(true);
    await consumeWorkspace(orm, world.workspaceId, { log: () => {} });
    const got = await orm
      .select({ to: notification.recipientId })
      .from(notification)
      .where(eq(notification.workspaceId, world.workspaceId));
    const recipients = got.map((g) => g.to);
    expect(recipients).toContain(fixture.members.admin.id);
    expect(recipients).not.toContain(fixture.members.owner.id);
    expect(recipients).not.toContain(fixture.members.member.id);
  }, 240_000);
});
