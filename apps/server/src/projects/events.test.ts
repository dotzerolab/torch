import { event, notification, project } from '@torch/shared/db/schema';
import { and, asc, eq, like } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { V1_EVENT_TYPES } from '../v1/feed.ts';

// Failure injection for the outbox write only: one test makes every event writer throw to prove that a project change and
// its events roll back together. Everything else in this file runs the real code.
const fault = vi.hoisted(() => ({ failEvents: false }));
vi.mock('./events.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./events.ts')>();
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === 'function'
        ? async (...args: unknown[]) => {
            if (fault.failEvents) throw new Error('outbox is down');
            return (value as (...a: unknown[]) => unknown)(...args);
          }
        : value,
    ]),
  ) as typeof actual;
});

import { consumeWorkspace } from '../notifications/consume.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Harness } from '../test/v1-harness.ts';
import {
  createMilestone,
  deleteMilestone,
  reorderMilestones,
  updateMilestone,
} from './milestones.ts';
import {
  addProjectTeam,
  archiveProject,
  createProject,
  removeProjectTeam,
  setProjectMembers,
  unarchiveProject,
  updateProject,
} from './service.ts';
import { deleteUpdate, editUpdate, postUpdate } from './updates.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/events.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

describe.skipIf(!databaseUrl)('project events', () => {
  const getDb = useSharedDatabase();
  const harness = createV1Harness(getDb);

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const who = (name: Who) => actorOf(db, f, name);
    const events = async () =>
      db.orm
        .select()
        .from(event)
        .where(and(eq(event.workspaceId, f.workspaceId), like(event.type, 'project.%')))
        .orderBy(asc(event.ord));
    const made = got(
      await createProject(db.orm, await who('owner'), {
        name: 'Launch',
        teamIds: [f.teams.eng.id],
      }),
    ).value;
    return { db, f, who, events, p: made };
  }

  it('create writes project.created with ids only, no team, the actor and the client', async () => {
    const w = await world();
    const [created, ...rest] = await w.events();
    expect(rest).toEqual([]);
    expect(created).toMatchObject({
      type: 'project.created',
      version: 1,
      teamId: null,
      subjectType: 'project',
      subjectId: w.p.id,
      actorId: w.f.members.owner.id,
      client: 'web',
      data: { projectId: w.p.id, status: 'backlog' },
    });
  });

  it('a status change writes updated and status_changed once each, in that order', async () => {
    const w = await world();
    const owner = await w.who('owner');
    got(await updateProject(w.db.orm, owner, w.p.id, { status: 'started' }));
    const rows = (await w.events()).slice(1);
    expect(rows.map((row) => row.type)).toEqual(['project.updated', 'project.status_changed']);
    expect(rows[0]?.data).toEqual({
      projectId: w.p.id,
      changed: ['status'],
      changes: { status: { from: 'backlog', to: 'started' } },
    });
    expect(rows[1]?.data).toEqual({ projectId: w.p.id, from: 'backlog', to: 'started' });
  });

  it('content edits write updated with changed: [content] and no text', async () => {
    const w = await world();
    const owner = await w.who('owner');
    got(
      await updateProject(w.db.orm, owner, w.p.id, {
        content: 'ZZ-long-secret-content',
        summary: 'ZZ-summary-text',
        name: 'ZZ-new-name',
      }),
    );
    const [updated] = (await w.events()).slice(1);
    expect(updated?.data).toEqual({
      projectId: w.p.id,
      changed: ['content', 'name', 'summary'],
      changes: {},
    });
    const text = JSON.stringify(await w.events());
    for (const secret of ['ZZ-long-secret-content', 'ZZ-summary-text', 'ZZ-new-name']) {
      expect(text).not.toContain(secret);
    }
  });

  it('dates and lead are recorded with before and after; a change that changes nothing writes nothing', async () => {
    const w = await world();
    const owner = await w.who('owner');
    got(
      await updateProject(w.db.orm, owner, w.p.id, {
        targetDate: '2027-01-01',
        leadId: w.f.members.member.id,
      }),
    );
    const [updated] = (await w.events()).slice(1);
    expect(updated?.data).toMatchObject({
      changed: ['leadId', 'targetDate'],
      changes: {
        targetDate: { from: null, to: '2027-01-01' },
        leadId: { from: null, to: w.f.members.member.id },
      },
    });
    const before = (await w.events()).length;
    got(await updateProject(w.db.orm, owner, w.p.id, { targetDate: '2027-01-01' }));
    got(await archiveProject(w.db.orm, owner, w.p.id));
    got(await archiveProject(w.db.orm, owner, w.p.id));
    got(await unarchiveProject(w.db.orm, owner, w.p.id));
    const after = await w.events();
    expect(after.length - before).toBe(2);
    expect(after.slice(before).map((row) => (row.data as { changed: string[] }).changed)).toEqual([
      ['archived'],
      ['archived'],
    ]);
  });

  it('teams, members, milestones and health are recorded as keys only', async () => {
    const w = await world();
    const owner = await w.who('owner');
    got(await addProjectTeam(w.db.orm, owner, w.p.id, w.f.teams.ops.id));
    got(await removeProjectTeam(w.db.orm, owner, w.p.id, w.f.teams.ops.id));
    got(await setProjectMembers(w.db.orm, owner, w.p.id, [w.f.members.member.id]));
    const m = got(
      await createMilestone(w.db.orm, owner, w.p.id, {
        name: 'ZZ-milestone',
        description: 'ZZ-desc',
      }),
    ).value;
    const m2 = got(await createMilestone(w.db.orm, owner, w.p.id, { name: 'second' })).value;
    got(await updateMilestone(w.db.orm, owner, m.id, { name: 'ZZ-renamed' }));
    got(await reorderMilestones(w.db.orm, owner, w.p.id, [m.id, m2.id]));
    got(await reorderMilestones(w.db.orm, owner, w.p.id, [m2.id, m.id]));
    got(await deleteMilestone(w.db.orm, owner, m.id));
    const rows = (await w.events()).slice(1);
    const changed = rows.map((row) => (row.data as { changed: string[] }).changed.join(','));
    // The first reorder keeps the order it found and writes nothing.
    expect(changed).toEqual(['teams', 'teams', 'members', ...Array(5).fill('milestones')]);
    const text = JSON.stringify(rows);
    for (const secret of ['ZZ-milestone', 'ZZ-desc', 'ZZ-renamed'])
      expect(text).not.toContain(secret);
  });

  it('posting an update writes project.update_posted with the health and ids, never the text; edits and deletes write updated only when the health changes', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const a = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'at_risk', body: 'ZZ-status-body' }),
    ).value;
    const b = got(
      await postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'ZZ-second-body' }),
    ).value;
    got(await editUpdate(w.db.orm, owner, a.id, { body: 'ZZ-edited-body' }));
    got(await editUpdate(w.db.orm, owner, b.id, { health: 'off_track' }));
    got(await deleteUpdate(w.db.orm, owner, a.id));
    got(await deleteUpdate(w.db.orm, owner, b.id));
    const rows = (await w.events()).slice(1);
    expect(rows.map((row) => row.type)).toEqual([
      'project.update_posted',
      'project.update_posted',
      'project.updated',
      'project.updated',
    ]);
    expect(rows[0]?.data).toEqual({ projectId: w.p.id, updateId: a.id, health: 'at_risk' });
    expect(rows[2]?.data).toEqual({
      projectId: w.p.id,
      changed: ['health'],
      changes: { health: { from: 'on_track', to: 'off_track' } },
    });
    expect(rows[3]?.data).toEqual({
      projectId: w.p.id,
      changed: ['health'],
      changes: { health: { from: 'off_track', to: null } },
    });
    const text = JSON.stringify(rows);
    for (const secret of ['ZZ-status-body', 'ZZ-second-body', 'ZZ-edited-body']) {
      expect(text).not.toContain(secret);
    }
  });

  it('a replay with the same Idempotency-Key writes the events once', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const before = (await w.events()).length;
    got(
      await updateProject(
        w.db.orm,
        owner,
        w.p.id,
        { status: 'planned' },
        { idempotencyKey: 'e-1' },
      ),
    );
    got(
      await updateProject(
        w.db.orm,
        owner,
        w.p.id,
        { status: 'planned' },
        { idempotencyKey: 'e-1' },
      ),
    );
    expect((await w.events()).length - before).toBe(2);
  });

  it('rollback leaves none: a project change whose event cannot be written changes nothing', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const before = (await w.events()).length;
    fault.failEvents = true;
    try {
      await expect(updateProject(w.db.orm, owner, w.p.id, { status: 'started' })).rejects.toThrow(
        'outbox is down',
      );
      await expect(
        createProject(w.db.orm, owner, { name: 'Ghost', teamIds: [w.f.teams.eng.id] }),
      ).rejects.toThrow('outbox is down');
      await expect(
        postUpdate(w.db.orm, owner, w.p.id, { health: 'on_track', body: 'x' }),
      ).rejects.toThrow('outbox is down');
    } finally {
      fault.failEvents = false;
    }
    expect((await w.events()).length).toBe(before);
    const [row] = await w.db.orm.select().from(project).where(eq(project.id, w.p.id));
    expect(row).toMatchObject({ status: 'backlog', health: null });
    const ghosts = await w.db.orm
      .select()
      .from(project)
      .where(and(eq(project.workspaceId, w.f.workspaceId), eq(project.name, 'Ghost')));
    expect(ghosts).toEqual([]);
  });

  it('a v1 feed contains none of them, and V1_EVENT_TYPES is unchanged', async () => {
    expect([...V1_EVENT_TYPES].filter((type) => !type.startsWith('issue.'))).toEqual([]);
    const s = await harness.setup();
    const owner = await actorOf(s.db, s.f, 'owner');
    const p = got(
      await createProject(s.db.orm, owner, { name: 'Launch', teamIds: [s.f.teams.eng.id] }),
    ).value;
    got(await updateProject(s.db.orm, owner, p.id, { status: 'started' }));
    got(await postUpdate(s.db.orm, owner, p.id, { health: 'on_track', body: 'x' }));
    await makeIssue(s.db, s.f, s.f.teams.eng.id, 'An issue', { projectId: p.id });
    const answer = await s.call('GET', '/api/v1/events', { query: { limit: '200' } });
    expect(answer.status).toBe(200);
    const text = JSON.stringify(answer.json);
    expect(text).not.toContain('project.');
    expect(text).toContain('issue.created');
  });

  it('a project event makes no notification, and the consumer moves past it', async () => {
    const w = await world();
    const owner = await w.who('owner');
    got(
      await updateProject(w.db.orm, owner, w.p.id, {
        status: 'started',
        leadId: w.f.members.member.id,
      }),
    );
    got(await postUpdate(w.db.orm, owner, w.p.id, { health: 'at_risk', body: 'x' }));
    const warnings: string[] = [];
    const first = await consumeWorkspace(w.db.orm, w.f.workspaceId, {
      log: (line) => warnings.push(line),
    });
    expect(first.processed).toBeGreaterThan(0);
    const made = await w.db.orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, w.f.workspaceId));
    expect(made).toEqual([]);
    expect(warnings).toEqual([]);
    expect((await consumeWorkspace(w.db.orm, w.f.workspaceId, { log: () => {} })).processed).toBe(
      0,
    );
  });
});
