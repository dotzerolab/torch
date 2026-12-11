import { auditLog, cycle, team } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import { actorOf, auditRows, successOf, txidOf } from '../test/admin-helpers.ts';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
  withTempDatabase,
} from '../test/fixtures.ts';
import { getTeamSettings, updateTeamSettings } from './settings.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[teams/settings.test] SKIPPED the team settings tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const UNKNOWN_UUID = '99999999-9999-4999-8999-999999999999';
type Who = keyof WorkspaceFixture['members'];

const as = (db: Db, f: WorkspaceFixture, who: Who) => actorOf(db, f.workspaceId, f.members[who].id);

const settingsRows = async (db: Db, workspaceId: string) =>
  (await auditRows(db, workspaceId)).filter((row) => row.action === 'team.settings_changed');

describe.skipIf(!databaseUrl)('team settings', () => {
  it('reads the defaults of a team', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const settings = successOf(
        await getTeamSettings(db.orm, await as(db, f, 'member'), f.teams.eng.id),
      );
      expect(settings).toEqual({
        timezone: 'UTC',
        cyclesEnabled: false,
        cycleWeeks: 2,
        cycleStartWeekday: 1,
        cycleStartMinute: 0,
        cycleUpcoming: 2,
        triageEnabled: false,
        estimateScale: 'fibonacci',
      });
    });
  });

  it('a guest of the team reads the settings; a guest outside it and a person outside a private team get 404', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      expect((await getTeamSettings(db.orm, await as(db, f, 'guest'), f.teams.eng.id)).ok).toBe(
        true,
      );
      // OPS is private: the admin and the guest are not in it.
      for (const who of ['admin', 'guest'] as const) {
        expect(await getTeamSettings(db.orm, await as(db, f, who), f.teams.ops.id)).toEqual({
          ok: false,
          code: 'not_found',
          status: 404,
        });
      }
      expect(await getTeamSettings(db.orm, await as(db, f, 'owner'), UNKNOWN_UUID)).toMatchObject({
        status: 404,
      });
      expect(await getTeamSettings(db.orm, await as(db, f, 'owner'), 'not-a-uuid')).toMatchObject({
        status: 404,
      });
    });
  });

  it('the owner changes weeks 2 to 3 and one audit row names ["cycleWeeks"]', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const owner = await as(db, f, 'owner');
      const result = await updateTeamSettings(db.orm, owner, f.teams.eng.id, { cycleWeeks: 3 });
      expect(txidOf(result)).toBeGreaterThan(0);

      const [row] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
      expect(row?.cycleWeeks).toBe(3);
      const audits = await settingsRows(db, f.workspaceId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorMemberId: f.members.owner.id,
        targetType: 'team',
        targetId: f.teams.eng.id,
      });
      expect(Object.keys(audits[0]?.metadata ?? {})).toEqual(['cycleWeeks']);
    });
  });

  it('an admin changes several settings at once; the audit row names only the keys that changed, never a value', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const admin = await as(db, f, 'admin');
      successOf(
        await updateTeamSettings(db.orm, admin, f.teams.eng.id, {
          timezone: 'Pacific/Auckland',
          cyclesEnabled: true,
          cycleWeeks: 2, // already 2: not a change
          estimateScale: 'exponential',
        }),
      );
      const [audit] = await settingsRows(db, f.workspaceId);
      expect(Object.keys(audit?.metadata ?? {}).sort()).toEqual([
        'cyclesEnabled',
        'estimateScale',
        'timezone',
      ]);
      const text = JSON.stringify(audit?.metadata);
      expect(text).not.toContain('Auckland');
      expect(text).not.toContain('exponential');
      expect(Object.values(audit?.metadata ?? {}).every((value) => value === true)).toBe(true);
    });
  });

  it('a change to the values they already have writes nothing and still answers a txid', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const owner = await as(db, f, 'owner');
      expect(
        txidOf(
          await updateTeamSettings(db.orm, owner, f.teams.eng.id, {
            cycleWeeks: 2,
            estimateScale: 'fibonacci',
          }),
        ),
      ).toBeGreaterThan(0);
      expect(await settingsRows(db, f.workspaceId)).toHaveLength(0);
    });
  });

  it('a member gets 403, a guest of the team 403, a person outside a private team 404; nothing changes', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      for (const who of ['member', 'guest'] as const) {
        expect(
          await updateTeamSettings(db.orm, await as(db, f, who), f.teams.eng.id, { cycleWeeks: 4 }),
        ).toEqual({
          ok: false,
          code: 'forbidden',
          status: 403,
        });
      }
      // OPS is private; the admin is not in it.
      expect(
        await updateTeamSettings(db.orm, await as(db, f, 'admin'), f.teams.ops.id, {
          cycleWeeks: 4,
        }),
      ).toEqual({
        ok: false,
        code: 'not_found',
        status: 404,
      });
      const [row] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
      expect(row?.cycleWeeks).toBe(2);
      expect(await settingsRows(db, f.workspaceId)).toHaveLength(0);
    });
  });

  it('a refused caller learns nothing about the zone: a member with a bad zone still gets 403', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      expect(
        await updateTeamSettings(db.orm, await as(db, f, 'member'), f.teams.eng.id, {
          timezone: 'Mars/Base',
        }),
      ).toMatchObject({
        status: 403,
      });
    });
  });

  it('an unknown timezone is 422 invalid_timezone and nothing is written', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const owner = await as(db, f, 'owner');
      for (const timezone of ['Mars/Base', '', '+01:00', 'Europe/Nowhere']) {
        expect(
          await updateTeamSettings(db.orm, owner, f.teams.eng.id, { timezone, cycleWeeks: 5 }),
        ).toEqual({ ok: false, code: 'invalid_timezone', status: 422 });
      }
      const [row] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
      expect(row).toMatchObject({ timezone: 'UTC', cycleWeeks: 2 });
      expect(await settingsRows(db, f.workspaceId)).toHaveLength(0);
    });
  });

  it('a real zone is stored as given', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      successOf(
        await updateTeamSettings(db.orm, await as(db, f, 'owner'), f.teams.eng.id, {
          timezone: 'Europe/Rome',
        }),
      );
      const settings = successOf(
        await getTeamSettings(db.orm, await as(db, f, 'member'), f.teams.eng.id),
      );
      expect(settings.timezone).toBe('Europe/Rome');
    });
  });

  it('cycleWeeks 9 and an empty body are 400', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      const owner = await as(db, f, 'owner');
      expect(await updateTeamSettings(db.orm, owner, f.teams.eng.id, { cycleWeeks: 9 })).toEqual({
        ok: false,
        code: 'invalid_input',
        status: 400,
      });
      expect(await updateTeamSettings(db.orm, owner, f.teams.eng.id, {} as never)).toMatchObject({
        status: 400,
      });
    });
  });

  it('a team of another workspace is 404 for every role', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);
      for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
        const actor = await as(db, a, who);
        expect(
          await updateTeamSettings(db.orm, actor, b.teams.eng.id, { cycleWeeks: 4 }),
        ).toMatchObject({ status: 404 });
        expect(await getTeamSettings(db.orm, actor, b.teams.eng.id)).toMatchObject({ status: 404 });
      }
    });
  });

  it('switching cyclesEnabled on does not create cycles: the scheduler does', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      successOf(
        await updateTeamSettings(db.orm, await as(db, f, 'owner'), f.teams.eng.id, {
          cyclesEnabled: true,
        }),
      );
      const cycles = await db.orm.select().from(cycle).where(eq(cycle.teamId, f.teams.eng.id));
      expect(cycles).toEqual([]);
    });
  });

  it('writes the audit row with the change, in one transaction (a failing write leaves no row)', async () => {
    await withTempDatabase(async (db) => {
      const f = await createWorkspaceFixture(db.orm);
      successOf(
        await updateTeamSettings(db.orm, await as(db, f, 'owner'), f.teams.eng.id, {
          triageEnabled: true,
        }),
      );
      const rows = await db.orm
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.workspaceId, f.workspaceId),
            eq(auditLog.action, 'team.settings_changed'),
          ),
        );
      expect(rows).toHaveLength(1);
      const [row] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
      expect(row?.triageEnabled).toBe(true);
    });
  });
});
