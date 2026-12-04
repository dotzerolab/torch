// Test helper: a service account listed in some teams of a fixture workspace, with one token. Made through the
// real service functions as the fixture's owner, so the rows are exactly what an admin would have made.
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

export async function makeServiceToken(
  db: Db,
  f: WorkspaceFixture,
  opts: { teamIds?: string[]; name?: string; rateLimitPerMinute?: number; now?: Date } = {},
): Promise<TestServiceToken> {
  const owner = await actorOf(db, f.workspaceId, f.members.owner.id);
  const { account } = successOf(
    await createServiceAccount(db.orm, owner, {
      name: opts.name ?? 'Test integrator',
      teamIds: opts.teamIds ?? [f.teams.eng.id],
    }),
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
