// Test helper: a service account listed in some teams of a workspace, with one token. Made through the real service
// functions as an owner, so the rows are exactly what an admin would have made.
import type { Actor } from '@torch/shared/permissions';
import type { Db } from '../db.ts';
import { createServiceAccount, createServiceToken } from '../service-accounts/service.ts';
import { actorOf, successOf } from './admin-helpers.ts';
import type { WorkspaceFixture } from './fixtures.ts';

export type TestServiceToken = {
  accountId: string;
  tokenId: string;
  /** The secret, as the integrator holds it. Test data only: made here, never read from anywhere. */
  secret: string;
  /** The owner who made it, for further admin calls. */
  owner: Actor;
};

type Options = { name?: string; rateLimitPerMinute?: number; now?: Date };

/** An account in `teamIds` of the workspace, made by its owner. */
export async function makeServiceTokenIn(
  db: Db,
  workspaceId: string,
  ownerId: string,
  teamIds: string[],
  opts: Options = {},
): Promise<TestServiceToken> {
  const owner = await actorOf(db, workspaceId, ownerId);
  const { account } = successOf(
    await createServiceAccount(db.orm, owner, { name: opts.name ?? 'Test integrator', teamIds }),
  );
  const { token, secret } = successOf(
    await createServiceToken(
      db.orm,
      owner,
      account.id,
      {
        name: 'Test token',
        ...(opts.rateLimitPerMinute === undefined
          ? {}
          : { rateLimitPerMinute: opts.rateLimitPerMinute }),
      },
      opts.now,
    ),
  );
  return { accountId: account.id, tokenId: token.id, secret, owner };
}

/** The same for a fixture workspace; by default the account is in the public ENG team. */
export function makeServiceToken(
  db: Db,
  f: WorkspaceFixture,
  opts: Options & { teamIds?: string[] } = {},
): Promise<TestServiceToken> {
  return makeServiceTokenIn(
    db,
    f.workspaceId,
    f.members.owner.id,
    opts.teamIds ?? [f.teams.eng.id],
    opts,
  );
}
