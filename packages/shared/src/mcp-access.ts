// What a person sends to make a personal token, and what the settings routes show about tokens and connections.
// Shared so the web validates before sending and the server validates what arrives. No Node imports: this file
// reaches the browser bundle. A secret never appears in these shapes except in the one answer that makes a token.
import { z } from 'zod';
import { MCP_SCOPES, type McpScope } from './mcp-scopes.ts';

/** A person holds at most this many live (neither revoked nor expired) personal tokens. */
export const MAX_LIVE_PERSONAL_TOKENS = 20;
/** The lifetimes a personal token may have, in days; the middle one is the default. Never unlimited. */
export const PERSONAL_TOKEN_LIFETIMES = [30, 90, 365] as const;
export const DEFAULT_PERSONAL_TOKEN_DAYS = 90;
/** How long a revoked or expired token or connection stays in the list before the cleanup removes it. */
export const ENDED_ACCESS_VISIBLE_DAYS = 90;

/** No control character (C0, C1, line breaks) and no format character (zero width, bidirectional marks). */
export const noControlOrFormatChars = (value: string): boolean => !/[\p{Cc}\p{Cf}]/u.test(value);

export const createPersonalTokenInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(noControlOrFormatChars, 'The name holds a character that cannot be shown.'),
  scopes: z
    .array(z.enum(MCP_SCOPES))
    .min(1)
    .max(MCP_SCOPES.length)
    // Duplicates merge and the order is the one of MCP_SCOPES, so the stored value is canonical.
    .transform((scopes): McpScope[] => MCP_SCOPES.filter((scope) => scopes.includes(scope))),
  expiresInDays: z
    .union([z.literal(30), z.literal(90), z.literal(365)])
    .default(DEFAULT_PERSONAL_TOKEN_DAYS),
});
export type CreatePersonalTokenInput = z.input<typeof createPersonalTokenInput>;

/** A personal token as its owner and the workspace's admins see it: the prefix tells tokens apart, nothing opens one. */
export type MemberTokenDto = {
  id: string;
  memberId: string;
  name: string;
  prefix: string;
  scopes: McpScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

/** A connection: one client a person let act as them. */
export type McpGrantDto = {
  id: string;
  memberId: string;
  clientName: string;
  clientKind: 'cimd' | 'dcr';
  redirectHost: string;
  scopes: McpScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

/**
 * One call a connected client made, as the history shows it: who, with which client, which tool, how it went and how
 * long it took. Never what the call carried (arguments) or answered (results).
 */
export type McpCallDto = {
  id: string;
  memberId: string;
  clientName: string;
  tool: string;
  outcome: 'ok' | 'tool_error' | 'refused' | 'rate_limited' | 'error';
  durationMs: number;
  createdAt: string;
};
