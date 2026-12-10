import { handoff } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { loadHandoffDtos } from './dto.ts';
import { releaseDue, startHandoffRelease } from './release.ts';
import { at, cancelRow, clock, deactivate, send, T0 } from './test-helpers.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[handoffs/release.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('release of handoffs', () => {
  const getDb = useSharedDatabase();

  async function world() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    return { db, f };
  }
  const row = async (w: { db: ReturnType<typeof getDb> }, id: string) => {
    const [r] = await w.db.orm.select().from(handoff).where(eq(handoff.id, id));
    return r;
  };

  it('releaseDue releases only handoffs whose release_at has passed, once', async () => {
    const w = await world();
    const early = await send(w, 'owner', ['member'], { now: T0 });
    const late = await send(w, 'owner', ['member'], { now: at(30) });

    // Both windows are still open 59 s after the first send.
    expect(
      await releaseDue(w.db.orm, { now: clock(at(59)), workspaceId: w.f.workspaceId }),
    ).toEqual({
      released: 0,
    });
    expect((await row(w, early.id))?.releasedAt).toBeNull();

    expect(
      await releaseDue(w.db.orm, { now: clock(at(60)), workspaceId: w.f.workspaceId }),
    ).toEqual({
      released: 1,
    });
    expect((await row(w, early.id))?.releasedAt?.toISOString()).toBe(at(60).toISOString());
    expect((await row(w, late.id))?.releasedAt).toBeNull();

    // Released once: a second run changes nothing.
    expect(
      await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId }),
    ).toEqual({
      released: 0,
    });
    expect((await row(w, early.id))?.releasedAt?.toISOString()).toBe(at(60).toISOString());

    expect(
      await releaseDue(w.db.orm, { now: clock(at(90)), workspaceId: w.f.workspaceId }),
    ).toEqual({
      released: 1,
    });
  });

  it('two releaseDue calls at once release each handoff once', async () => {
    const w = await world();
    for (let i = 0; i < 12; i++) await send(w, 'owner', ['member'], { now: T0 });
    const runs = await Promise.all(
      Array.from({ length: 4 }, () =>
        releaseDue(w.db.orm, { now: clock(at(120)), limit: 5, workspaceId: w.f.workspaceId }),
      ),
    );
    expect(runs.reduce((sum, r) => sum + r.released, 0)).toBe(12);
  });

  it('releaseDue works through more handoffs than one batch', async () => {
    const w = await world();
    for (let i = 0; i < 7; i++) await send(w, 'owner', ['member'], { now: T0 });
    expect(
      await releaseDue(w.db.orm, { now: clock(at(61)), limit: 3, workspaceId: w.f.workspaceId }),
    ).toEqual({ released: 7 });
  });

  it('a recipient deactivated before release does not stop the release for the others and shows as unreachable to the sender', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member', 'admin']);
    await deactivate(w, w.f.members.member.id, at(10));
    expect(
      await releaseDue(w.db.orm, { now: clock(at(61)), workspaceId: w.f.workspaceId }),
    ).toEqual({
      released: 1,
    });
    const [seen] = await loadHandoffDtos(w.db.orm, await actorOf(w.db, w.f, 'owner'), [sent.id]);
    const byMember = new Map((seen?.recipients ?? []).map((r) => [r.member.id, r]));
    expect(byMember.get(w.f.members.member.id)?.unreachable).toBe(true);
    expect(byMember.get(w.f.members.admin.id)?.unreachable).toBe(false);
  });

  it('a canceled or withdrawn handoff is never released', async () => {
    const w = await world();
    const canceled = await send(w, 'owner', ['member']);
    await cancelRow(w, canceled.id, at(5));
    const { undoSend } = await import('./send.ts');
    const withdrawn = await send(w, 'owner', ['member']);
    await undoSend(w.db.orm, await actorOf(w.db, w.f, 'owner'), withdrawn.id, {
      now: clock(at(2)),
    });

    expect(
      await releaseDue(w.db.orm, { now: clock(at(120)), workspaceId: w.f.workspaceId }),
    ).toEqual({
      released: 0,
    });
    expect((await row(w, canceled.id))?.releasedAt).toBeNull();
    expect(await row(w, withdrawn.id)).toBeUndefined();
  });

  it('the schedule releases due handoffs on its own and stops when asked', async () => {
    const w = await world();
    const sent = await send(w, 'owner', ['member'], { now: new Date(Date.now() - 120_000) });
    const log = vi.fn();
    const stop = startHandoffRelease(w.db.orm, { everyMs: 20, log });
    try {
      await vi.waitFor(async () => expect((await row(w, sent.id))?.releasedAt).not.toBeNull(), {
        timeout: 5000,
      });
    } finally {
      stop();
    }
    // The log line carries a count, never a title or an address.
    for (const call of log.mock.calls) expect(String(call[0])).not.toContain(sent.title);
  });
});
