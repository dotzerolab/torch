import { issue, projectMilestone } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue, type Who } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import {
  createMilestone,
  deleteMilestone,
  listMilestones,
  reorderMilestones,
  updateMilestone,
} from './milestones.ts';
import { createProject } from './service.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn('[projects/milestones.test] SKIPPED: DATABASE_URL is not set (see .env.example).');
}

function got<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    const refused = result as unknown as { status: number; code: string };
    throw new Error(`refused: ${refused.status} ${refused.code}`);
  }
  return result as Extract<T, { ok: true }>;
}

function refusedWith(result: { ok: boolean }, status: number, code?: string) {
  expect(result.ok).toBe(false);
  const refused = result as unknown as { status: number; code: string };
  expect(refused.status).toBe(status);
  if (code) expect(refused.code).toBe(code);
}

describe.skipIf(!databaseUrl)('milestones', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const who = (name: Who) => actorOf(db, f, name);
    const project = async (teamIds: string[], by: Who = 'owner') =>
      got(await createProject(db.orm, await who(by), { name: 'P', teamIds })).value;
    return { db, f, who, project, eng: f.teams.eng.id, ops: f.teams.ops.id };
  }

  it('edit needs canEditProject: a guest is 403, a project the actor cannot see is 404, a mixed project seen through one team is 403', async () => {
    const w = await world();
    const open = await w.project([w.eng]);
    const secret = await w.project([w.ops]);
    const mixed = await w.project([w.eng, w.ops]);
    const made = got(
      await createMilestone(w.db.orm, await w.who('member'), open.id, { name: 'M1' }),
    );
    const id = made.value.id;

    const guest = await w.who('guest');
    refusedWith(await createMilestone(w.db.orm, guest, open.id, { name: 'x' }), 403, 'forbidden');
    refusedWith(await updateMilestone(w.db.orm, guest, id, { name: 'x' }), 403);
    refusedWith(await deleteMilestone(w.db.orm, guest, id), 403);
    refusedWith(await reorderMilestones(w.db.orm, guest, open.id, [id]), 403);
    // A guest still reads them.
    expect(got(await listMilestones(w.db.orm, guest, open.id)).value).toHaveLength(1);

    const admin = await w.who('admin');
    refusedWith(await createMilestone(w.db.orm, admin, secret.id, { name: 'x' }), 404, 'not_found');
    refusedWith(await listMilestones(w.db.orm, admin, secret.id), 404);
    refusedWith(await reorderMilestones(w.db.orm, admin, secret.id, []), 404);
    refusedWith(await createMilestone(w.db.orm, admin, mixed.id, { name: 'x' }), 403);
    // The milestone of a project the actor cannot see is 404 on its own id too.
    const hidden = got(
      await createMilestone(w.db.orm, await w.who('owner'), secret.id, { name: 'H' }),
    ).value;
    refusedWith(await updateMilestone(w.db.orm, admin, hidden.id, { name: 'x' }), 404);
    refusedWith(await deleteMilestone(w.db.orm, admin, hidden.id), 404);
    refusedWith(await updateMilestone(w.db.orm, admin, 'not-an-id', { name: 'x' }), 404);
  });

  it('delete clears issue.project_milestone_id and keeps project_id', async () => {
    const w = await world();
    const p = await w.project([w.eng]);
    const owner = await w.who('owner');
    const m = got(await createMilestone(w.db.orm, owner, p.id, { name: 'Beta' })).value;
    const made = await makeIssue(w.db, w.f, w.eng, 'in milestone', {
      projectId: p.id,
      projectMilestoneId: m.id,
    });
    got(await deleteMilestone(w.db.orm, owner, m.id));
    const [after] = await w.db.orm.select().from(issue).where(eq(issue.id, made.id));
    expect(after?.projectId).toBe(p.id);
    expect(after?.projectMilestoneId).toBeNull();
    expect(
      await w.db.orm.select().from(projectMilestone).where(eq(projectMilestone.id, m.id)),
    ).toEqual([]);
    expect(got(await listMilestones(w.db.orm, owner, p.id)).value).toEqual([]);
  });

  it('reorder with a foreign id is 422, and a valid order sticks', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const p = await w.project([w.eng]);
    const other = await w.project([w.eng]);
    const [a, b, c] = await Promise.all(
      ['A', 'B', 'C'].map(
        async (name) => got(await createMilestone(w.db.orm, owner, p.id, { name })).value,
      ),
    );
    if (!a || !b || !c) throw new Error('setup');
    const foreign = got(await createMilestone(w.db.orm, owner, other.id, { name: 'F' })).value;
    refusedWith(
      await reorderMilestones(w.db.orm, owner, p.id, [a.id, foreign.id]),
      422,
      'invalid_reference',
    );
    refusedWith(
      await reorderMilestones(w.db.orm, owner, p.id, ['99999999-9999-4999-8999-999999999999']),
      422,
    );
    got(await reorderMilestones(w.db.orm, owner, p.id, [c.id, a.id, b.id]));
    expect(got(await listMilestones(w.db.orm, owner, p.id)).value.map((m) => m.id)).toEqual([
      c.id,
      a.id,
      b.id,
    ]);
    // A partial list moves those to the front and keeps the rest after them in their order.
    got(await reorderMilestones(w.db.orm, owner, p.id, [b.id]));
    expect(got(await listMilestones(w.db.orm, owner, p.id)).value.map((m) => m.id)).toEqual([
      b.id,
      c.id,
      a.id,
    ]);
  });

  it('new milestones go to the end, in creation order', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const p = await w.project([w.eng]);
    const names = [];
    for (const name of ['one', 'two', 'three']) {
      names.push(got(await createMilestone(w.db.orm, owner, p.id, { name })).value.name);
    }
    expect(got(await listMilestones(w.db.orm, owner, p.id)).value.map((m) => m.name)).toEqual(
      names,
    );
  });

  it('target date outside the project dates is allowed (a warning, not an error)', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const p = got(
      await createProject(w.db.orm, owner, {
        name: 'Dated',
        teamIds: [w.eng],
        startDate: '2026-01-01',
        targetDate: '2026-03-01',
      }),
    ).value;
    const early = got(
      await createMilestone(w.db.orm, owner, p.id, { name: 'e', targetDate: '2025-12-01' }),
    ).value;
    expect(early.targetDate).toBe('2025-12-01');
    got(await updateMilestone(w.db.orm, owner, early.id, { targetDate: '2027-01-01' }));
    got(await updateMilestone(w.db.orm, owner, early.id, { targetDate: null }));
    expect(got(await listMilestones(w.db.orm, owner, p.id)).value[0]?.targetDate).toBeNull();
  });

  it('names are 1-120', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const p = await w.project([w.eng]);
    refusedWith(await createMilestone(w.db.orm, owner, p.id, { name: '' }), 400, 'invalid_input');
    refusedWith(await createMilestone(w.db.orm, owner, p.id, { name: 'x'.repeat(121) }), 400);
    const ok = got(await createMilestone(w.db.orm, owner, p.id, { name: 'x'.repeat(120) })).value;
    refusedWith(await updateMilestone(w.db.orm, owner, ok.id, { name: ' ' }), 400);
    refusedWith(await updateMilestone(w.db.orm, owner, ok.id, {}), 400);
  });

  it('counts issues and done among the issues of teams the reader sees', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const p = await w.project([w.eng, w.ops]);
    const m = got(await createMilestone(w.db.orm, owner, p.id, { name: 'Ship' })).value;
    const link = { projectId: p.id, projectMilestoneId: m.id };
    await makeIssue(w.db, w.f, w.eng, 'e-open', link);
    await makeIssue(w.db, w.f, w.eng, 'e-done', { ...link, stateId: w.f.states.eng.completed.id });
    await makeIssue(w.db, w.f, w.ops, 'o-open', link);
    await makeIssue(w.db, w.f, w.ops, 'o-done', { ...link, stateId: w.f.states.ops.completed.id });
    await makeIssue(w.db, w.f, w.eng, 'e-canceled', {
      ...link,
      stateId: w.f.states.eng.canceled.id,
    });

    const seenByOwner = got(await listMilestones(w.db.orm, owner, p.id)).value[0];
    expect(seenByOwner).toMatchObject({ issues: 4, done: 2 });
    const seenByAdmin = got(await listMilestones(w.db.orm, await w.who('admin'), p.id)).value[0];
    expect(seenByAdmin).toMatchObject({ issues: 2, done: 1 });
  });

  it('a replay with the same Idempotency-Key creates one milestone', async () => {
    const w = await world();
    const owner = await w.who('owner');
    const p = await w.project([w.eng]);
    const first = got(
      await createMilestone(w.db.orm, owner, p.id, { name: 'Once' }, { idempotencyKey: 'm-1' }),
    );
    const again = got(
      await createMilestone(w.db.orm, owner, p.id, { name: 'Once' }, { idempotencyKey: 'm-1' }),
    );
    expect(again.replayed).toBe(true);
    expect(again.value.id).toBe(first.value.id);
    expect(got(await listMilestones(w.db.orm, owner, p.id)).value).toHaveLength(1);
  });
});
