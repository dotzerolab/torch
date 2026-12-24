// The calls of the "Connect an app" page, one function per server route (`apps/server/src/tokens/routes.ts`). Plain
// `fetch` answers, kept nowhere: a query or mutation cache would hold the last answer, and the answer that makes a
// personal token carries its secret. Whoever calls `createPersonalToken` owns the secret and nobody else sees it.
import type {
  CreatePersonalTokenInput,
  McpCallDto,
  McpGrantDto,
  MemberTokenDto,
} from '@torch/shared/mcp-access';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { apiFetch } from '../../api.ts';

export type McpStatus = {
  /** The operator's switch: false means the connector is off and the page says so. */
  enabled: boolean;
  /** Signing in from an app works (the operator set the signing key); without it only personal tokens do. */
  oauth: boolean;
  /** The address of the connector. */
  url: string;
  offeredScopes: McpScope[];
};

export type McpAccess = { tokens: MemberTokenDto[]; connections: McpGrantDto[] };
export type McpCallPage = { items: McpCallDto[]; nextCursor: string | null };
/** The answer that makes a token: the one place its secret exists. */
export type CreatedToken = { token: MemberTokenDto; secret: string };

const base = (workspaceId: string) => `/api/w/${workspaceId}/mcp`;

export const fetchMcpStatus = (workspaceId: string) =>
  apiFetch<McpStatus>(`${base(workspaceId)}/status`);

/** The actor's own tokens and connections, or (`memberId`, owners and admins) one member's, filtered by the server. */
export const fetchMcpAccess = (workspaceId: string, opts: { memberId?: string } = {}) =>
  apiFetch<McpAccess>(
    `${base(workspaceId)}/access${opts.memberId ? `?member=${encodeURIComponent(opts.memberId)}` : ''}`,
  );

export const createPersonalToken = (workspaceId: string, input: CreatePersonalTokenInput) =>
  apiFetch<CreatedToken>(`${base(workspaceId)}/tokens`, {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const revokePersonalToken = (workspaceId: string, tokenId: string) =>
  apiFetch<undefined>(`${base(workspaceId)}/tokens/${encodeURIComponent(tokenId)}`, {
    method: 'DELETE',
  });

export const revokeMcpConnection = (workspaceId: string, connectionId: string) =>
  apiFetch<undefined>(`${base(workspaceId)}/connections/${encodeURIComponent(connectionId)}`, {
    method: 'DELETE',
  });

/** One page of the call history: the actor's own, or `member` (owners and admins). */
export function fetchMcpCalls(
  workspaceId: string,
  opts: { member?: string; cursor?: string } = {},
): Promise<McpCallPage> {
  const query = new URLSearchParams();
  if (opts.member) query.set('member', opts.member);
  if (opts.cursor) query.set('cursor', opts.cursor);
  const text = query.toString();
  return apiFetch<McpCallPage>(`${base(workspaceId)}/calls${text ? `?${text}` : ''}`);
}
