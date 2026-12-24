// Rows and workspaces for the component tests of the "Connect an app" page. Everything here is invented; a secret is
// built at run time, so no well-formed token is ever written in a file.
import type { McpCallDto, McpGrantDto, MemberTokenDto } from '@torch/shared/mcp-access';
import type { SessionWorkspace } from '../auth/useSession.ts';

export const workspace = (role: SessionWorkspace['role'] = 'member'): SessionWorkspace => ({
  id: 'w1',
  name: 'Demo',
  slug: 'demo',
  memberId: 'm1',
  role,
});

/** A secret in the shape the server makes (`trchp_` and 43 characters), different on every run. */
export const makeSecret = (): string =>
  `${'trchp'}_${Array.from(crypto.getRandomValues(new Uint8Array(43)), (byte) =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'.charAt(byte % 64),
  ).join('')}`;

export const token = (over: Partial<MemberTokenDto> = {}): MemberTokenDto => ({
  id: 't1',
  memberId: 'm1',
  name: 'Release script',
  prefix: 'trchp_Ab3x',
  scopes: ['read', 'write'],
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2027-03-01T10:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  ...over,
});

export const grant = (over: Partial<McpGrantDto> = {}): McpGrantDto => ({
  id: 'g1',
  memberId: 'm1',
  clientName: 'Example client',
  clientKind: 'cimd',
  redirectHost: 'client.example.test',
  scopes: ['read', 'handoffs'],
  createdAt: '2026-12-02T10:00:00.000Z',
  expiresAt: '2027-12-02T10:00:00.000Z',
  lastUsedAt: '2026-12-20T08:30:00.000Z',
  revokedAt: null,
  ...over,
});

export const call = (over: Partial<McpCallDto> = {}): McpCallDto => ({
  id: 'c1',
  memberId: 'm1',
  clientName: 'Example client',
  tool: 'issue_search',
  outcome: 'ok',
  durationMs: 42,
  createdAt: '2026-12-20T08:30:00.000Z',
  ...over,
});
