// Test helper: rows of a connected client written straight to the tables, so a test of the bearer layer does not
// depend on the services that make them in production. Secrets are generated here at run time, never written down.

import { mcpGrant, memberToken } from '@torch/shared/db/schema';
import type { McpScope } from '@torch/shared/mcp-scopes';
import type { Db } from '../db.ts';
import { generateSecret } from '../tokens/format.ts';
import type { WorkspaceFixture } from './fixtures.ts';

const DAY_MS = 86_400_000;

export type TestMemberToken = {
  secret: string;
  tokenId: string;
  memberId: string;
  grantId: string | null;
};

type Common = { memberId?: string; scopes?: McpScope[]; now?: Date; expiresInMs?: number };

/** A personal token of a member of the fixture (the `member` role by default). */
export async function makePersonalToken(
  db: Db,
  f: WorkspaceFixture,
  opts: Common & { name?: string } = {},
): Promise<TestMemberToken> {
  const memberId = opts.memberId ?? f.members.member.id;
  const made = generateSecret('personal');
  const created = opts.now ?? new Date();
  const [row] = await db.orm
    .insert(memberToken)
    .values({
      workspaceId: f.workspaceId,
      memberId,
      kind: 'personal',
      name: opts.name ?? 'Laptop script',
      prefix: made.prefix,
      tokenHash: made.hash,
      scopes: opts.scopes ?? ['read', 'write'],
      createdBy: memberId,
      createdAt: created,
      expiresAt: new Date(created.getTime() + (opts.expiresInMs ?? 90 * DAY_MS)),
    })
    .returning({ id: memberToken.id });
  if (!row) throw new Error('token insert returned no row');
  return { secret: made.secret, tokenId: row.id, memberId, grantId: null };
}

/** A connection of a member and one access token under it. */
export async function makeConnection(
  db: Db,
  f: WorkspaceFixture,
  opts: Common & {
    clientName?: string;
    grantScopes?: McpScope[];
    grantExpiresInMs?: number;
  } = {},
): Promise<TestMemberToken> {
  const memberId = opts.memberId ?? f.members.member.id;
  const created = opts.now ?? new Date();
  const scopes = opts.scopes ?? ['read', 'handoffs'];
  const [grant] = await db.orm
    .insert(mcpGrant)
    .values({
      workspaceId: f.workspaceId,
      memberId,
      clientId: 'https://client.example.test/metadata.json',
      clientKind: 'cimd',
      clientName: opts.clientName ?? 'Example client',
      redirectHost: 'client.example.test',
      scopes: opts.grantScopes ?? scopes,
      createdAt: created,
      expiresAt: new Date(created.getTime() + (opts.grantExpiresInMs ?? 365 * DAY_MS)),
    })
    .returning({ id: mcpGrant.id });
  if (!grant) throw new Error('grant insert returned no row');
  const made = generateSecret('access');
  const [row] = await db.orm
    .insert(memberToken)
    .values({
      workspaceId: f.workspaceId,
      memberId,
      kind: 'oauth',
      grantId: grant.id,
      prefix: made.prefix,
      tokenHash: made.hash,
      scopes,
      createdAt: created,
      expiresAt: new Date(created.getTime() + (opts.expiresInMs ?? 3_600_000)),
    })
    .returning({ id: memberToken.id });
  if (!row) throw new Error('token insert returned no row');
  return { secret: made.secret, tokenId: row.id, memberId, grantId: grant.id };
}
