// The teams an actor can see, by key: for a guest (and so for a service account) the teams they are in, for everybody
// else the public teams of the workspace and the private ones they belong to. The decision is `canSeeTeam`.
import { team } from '@torch/shared/db/schema';
import { canSeeTeam } from '@torch/shared/permissions';
import { asc, eq } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { type Failure, refuse } from '../issues/update-issue.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';

export type VisibleTeam = { id: string; key: string; name: string; private: boolean };

export function listVisibleTeams(
  orm: Orm,
  requested: ClientActor,
): Promise<{ ok: true; value: VisibleTeam[] } | Failure> {
  return orm.transaction(
    async (tx) => {
      const actor = await currentActor(tx, requested);
      if (!actor) return refuse('unauthenticated', 401);
      const rows = await tx
        .select({ id: team.id, key: team.key, name: team.name, private: team.private })
        .from(team)
        .where(eq(team.workspaceId, actor.workspaceId))
        .orderBy(asc(team.key));
      return {
        ok: true as const,
        value: rows.filter((row) =>
          canSeeTeam(actor, { id: row.id, workspaceId: actor.workspaceId, private: row.private }),
        ),
      };
    },
    { accessMode: 'read only' },
  );
}
