// The planning settings of a team: cycle calendar, triage and estimate scale. Reading needs to see the team; changing
// needs an owner or admin who sees it (`canConfigureTeamSettings`). A change is one transaction with its audit row, and
// the audit row names the settings that changed, never their values. Switching cycles on creates nothing: the
// scheduler creates cycles.
import { team } from '@torch/shared/db/schema';
import { type Actor, canConfigureTeamSettings, canSeeTeam } from '@torch/shared/permissions';
import { isValidTimezone } from '@torch/shared/planning/calendar';
import {
  TEAM_SETTING_KEYS,
  type TeamSettings,
  type TeamSettingsInput,
  teamSettingsInput,
} from '@torch/shared/planning/team-settings';
import { and, eq } from 'drizzle-orm';
import { recordAudit } from '../audit/log.ts';
import type { Orm } from '../db.ts';
import { currentTxid } from '../mutations/txid.ts';
import { currentActor } from '../permissions/current-actor.ts';
import { refuse, succeed } from '../util/refusal.ts';
import type { ServiceResult } from '../util/result.ts';
import { isUuid } from '../util/uuid.ts';

const SETTING_COLUMNS = {
  id: team.id,
  workspaceId: team.workspaceId,
  private: team.private,
  timezone: team.timezone,
  cyclesEnabled: team.cyclesEnabled,
  cycleWeeks: team.cycleWeeks,
  cycleStartWeekday: team.cycleStartWeekday,
  cycleStartMinute: team.cycleStartMinute,
  cycleUpcoming: team.cycleUpcoming,
  triageEnabled: team.triageEnabled,
  estimateScale: team.estimateScale,
} as const;

const settingsOf = (row: TeamSettings): TeamSettings => ({
  timezone: row.timezone,
  cyclesEnabled: row.cyclesEnabled,
  cycleWeeks: row.cycleWeeks,
  cycleStartWeekday: row.cycleStartWeekday,
  cycleStartMinute: row.cycleStartMinute,
  cycleUpcoming: row.cycleUpcoming,
  triageEnabled: row.triageEnabled,
  estimateScale: row.estimateScale,
});

/** The settings of a team the actor can see; any other team, one of another workspace and a bad id are 404. */
export async function getTeamSettings(
  orm: Orm,
  actor: Actor,
  teamId: string,
): Promise<ServiceResult<TeamSettings>> {
  if (!isUuid(teamId)) return refuse('not_found', 404);
  return orm.transaction(
    async (tx) => {
      const now = await currentActor(tx, actor);
      if (!now) return refuse('forbidden', 403);
      const [row] = await tx
        .select(SETTING_COLUMNS)
        .from(team)
        .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)));
      if (!row || !canSeeTeam(now, row)) return refuse('not_found', 404);
      return succeed(settingsOf(row));
    },
    { accessMode: 'read only' },
  );
}

/**
 * Changes some settings of a team. Order of refusals: bad shape 400; a team the actor cannot see 404; a team they see but
 * may not configure 403; an unknown zone 422 `invalid_timezone` (after the permission check, so a refused caller learns
 * nothing about zones). Settings that already have the given value are not changes: they write nothing.
 */
export async function updateTeamSettings(
  orm: Orm,
  actor: Actor,
  teamId: string,
  input: TeamSettingsInput,
): Promise<ServiceResult<{ txid: number }>> {
  const parsed = teamSettingsInput.safeParse(input);
  if (!parsed.success) return refuse('invalid_input', 400);
  if (!isUuid(teamId)) return refuse('not_found', 404);
  const changes = parsed.data;

  return orm.transaction(async (tx) => {
    // `no key update` as in team administration: `for update` would deadlock with the key-share lock of foreign keys.
    const [row] = await tx
      .select(SETTING_COLUMNS)
      .from(team)
      .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)))
      .for('no key update');
    if (!row) return refuse('not_found', 404);
    const now = await currentActor(tx, actor);
    if (!now || !canSeeTeam(now, row)) return refuse('not_found', 404);
    if (!canConfigureTeamSettings(now, row)) return refuse('forbidden', 403);
    if (changes.timezone !== undefined && !isValidTimezone(changes.timezone)) {
      return refuse('invalid_timezone', 422);
    }

    const current = settingsOf(row);
    const changed = TEAM_SETTING_KEYS.filter(
      (key) => changes[key] !== undefined && changes[key] !== current[key],
    );
    if (changed.length > 0) {
      await tx
        .update(team)
        .set(Object.fromEntries(changed.map((key) => [key, changes[key]])))
        .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)));
      await recordAudit(tx, {
        workspaceId: actor.workspaceId,
        actorMemberId: actor.memberId,
        action: 'team.settings_changed',
        targetType: 'team',
        targetId: teamId,
        metadata: Object.fromEntries(changed.map((key) => [key, true])),
      });
    }
    return succeed({ txid: await currentTxid(tx) });
  });
}
