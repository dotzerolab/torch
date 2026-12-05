// The eight kinds of caller of the v1 endpoint table (see v1/endpoints.ts), each a real token, cookie or header made
// fresh: the permission tests and the exit gates both run the table against them.
import type { Db } from '../db.ts';
import { deactivateServiceAccount, revokeServiceToken } from '../service-accounts/service.ts';
import type { V1CallerKind, V1Ids } from '../v1/endpoints.ts';
import { openSession, successOf } from './admin-helpers.ts';
import { createAuthTestApp } from './auth-app.ts';
import { createWorkspaceFixture } from './fixtures.ts';
import { makeServiceToken } from './service-tokens.ts';

export async function createV1Callers(db: Db) {
  const f = await createWorkspaceFixture(db.orm);
  const other = await createWorkspaceFixture(db.orm);
  const listed = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id] });
  const unlisted = await makeServiceToken(db, f, { teamIds: [f.teams.ops.id] });
  const foreign = await makeServiceToken(db, other, { teamIds: [other.teams.eng.id] });
  const revoked = await makeServiceToken(db, f);
  successOf(await revokeServiceToken(db.orm, revoked.owner, revoked.accountId, revoked.tokenId));
  const deactivated = await makeServiceToken(db, f);
  successOf(await deactivateServiceAccount(db.orm, deactivated.owner, deactivated.accountId));
  const cookie = (await openSession(db.orm, f.workspaceId, f.members.owner.id)).cookie;
  const engIssue = f.issues.eng[0];
  const opsIssue = f.issues.ops[0];
  if (!engIssue || !opsIssue) throw new Error('no fixture issues');
  const ids: V1Ids = {
    engTeamId: f.teams.eng.id,
    opsTeamId: f.teams.ops.id,
    engIssueId: engIssue.id,
    opsIssueId: opsIssue.id,
  };
  const headers: Record<V1CallerKind, Record<string, string>> = {
    listedTeam: { authorization: `Bearer ${listed.secret}` },
    unlistedTeam: { authorization: `Bearer ${unlisted.secret}` },
    otherWorkspace: { authorization: `Bearer ${foreign.secret}` },
    revoked: { authorization: `Bearer ${revoked.secret}` },
    deactivatedAccount: { authorization: `Bearer ${deactivated.secret}` },
    noToken: {},
    cookieOnly: { cookie },
    garbage: { authorization: 'Bearer trch_not-a-token' },
  };
  return { t: createAuthTestApp(db), headers, ids };
}
