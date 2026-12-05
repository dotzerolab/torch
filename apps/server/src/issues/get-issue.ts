// One issue by id or by identifier (`ENG-12`), with its description, as the actor may see it. Whatever the actor
// cannot see (a private team they are not in, a team they were removed from, another workspace) and whatever is not
// there (an unknown number, a malformed reference) is the same 404: the call is no way to learn what exists.
// The read is one snapshot (repeatable read), so the row, its labels and its references agree with each other.
import { issue, team } from '@torch/shared/db/schema';
import { canSeeTeam } from '@torch/shared/permissions';
import { and, eq, type SQL } from 'drizzle-orm';
import type { Orm, Tx } from '../db.ts';
import { currentActor } from '../permissions/current-actor.ts';
import type { ClientActor } from '../permissions/load-actor.ts';
import { isUuid } from '../util/uuid.ts';
import { type IssueDto, toIssueDto } from './dto.ts';
import { loadIssueExtras } from './issue-extras.ts';
import { type Failure, refuse } from './update-issue.ts';

/** A team key (a letter, then up to six letters or digits), a dash and an issue number that fits the column. */
const IDENTIFIER = /^([A-Za-z][A-Za-z0-9]{0,6})-([1-9][0-9]{0,8})$/;

export function getIssue(
  orm: Orm,
  requested: ClientActor,
  ref: string,
): Promise<{ ok: true; value: IssueDto } | Failure> {
  return orm.transaction((tx) => read(tx, requested, ref), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}

async function read(
  tx: Tx,
  requested: ClientActor,
  ref: string,
): Promise<{ ok: true; value: IssueDto } | Failure> {
  const identifier = IDENTIFIER.exec(ref);
  if (!isUuid(ref) && !identifier) return refuse('not_found', 404);

  const actor = await currentActor(tx, requested);
  if (!actor) return refuse('unauthenticated', 401);

  const which: SQL | undefined = identifier
    ? and(
        eq(team.key, (identifier[1] ?? '').toUpperCase()),
        eq(issue.number, Number(identifier[2])),
      )
    : eq(issue.id, ref.toLowerCase());
  const [found] = await tx
    .select({ row: issue, key: team.key, teamPrivate: team.private })
    .from(issue)
    .innerJoin(team, and(eq(team.workspaceId, issue.workspaceId), eq(team.id, issue.teamId)))
    .where(and(eq(issue.workspaceId, actor.workspaceId), which));
  if (
    !found ||
    !canSeeTeam(actor, {
      id: found.row.teamId,
      workspaceId: actor.workspaceId,
      private: found.teamPrivate,
    })
  ) {
    return refuse('not_found', 404);
  }

  const extras = await loadIssueExtras(tx, actor.workspaceId, [found.row.id]);
  return {
    ok: true,
    value: toIssueDto(found.row, {
      teamKey: found.key,
      labelIds: extras.labelIds.get(found.row.id) ?? [],
      externalRefs: extras.externalRefs.get(found.row.id) ?? [],
      includeDescription: true,
    }),
  };
}
