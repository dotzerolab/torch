// What a connected client may be granted (scopes), and how a role caps them. Pure: no Node imports, it reaches the
// browser bundle (the settings page lists scopes) and the OAuth server.
//
// - A token stores the scopes it was granted. It never stores a role: every call recomputes
//   `effectiveScopes(granted, currentRole)`, so a demoted person loses a scope at the next call.
// - Scopes only narrow. A scope never lets a client do what the person could not do in the app: every service
//   function still runs its own permission check.
import type { Role } from './permissions.ts';

/** Every scope the data model can hold. `admin` is reserved: it exists in the schema and is not offered yet. */
export const MCP_SCOPES = ['read', 'write', 'handoffs', 'admin'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/** The scopes a client may ask for and a person may grant today. */
export const OFFERED_SCOPES: readonly McpScope[] = ['read', 'write', 'handoffs'];

const BASE_SCOPES: readonly McpScope[] = ['read', 'write', 'handoffs'];

const inOrder = (scopes: ReadonlySet<McpScope>): McpScope[] =>
  MCP_SCOPES.filter((scope) => scopes.has(scope));

/**
 * The scopes a role may hold at most. Everybody may hold read, write and handoffs (a guest still sees only what a
 * guest sees: scopes do not widen visibility). Owners and admins could hold `admin`, but it is cut off unless it
 * is offered. `offered` is a parameter only so a test can widen it.
 */
export function allowedScopes(
  role: Role,
  offered: readonly McpScope[] = OFFERED_SCOPES,
): McpScope[] {
  const byRole = new Set<McpScope>(BASE_SCOPES);
  if (role === 'owner' || role === 'admin') byRole.add('admin');
  return inOrder(new Set(offered.filter((scope) => byRole.has(scope))));
}

/** What a call may use: the granted scopes that the current role still allows, in `MCP_SCOPES` order. */
export function effectiveScopes(
  granted: readonly McpScope[],
  role: Role,
  offered: readonly McpScope[] = OFFERED_SCOPES,
): McpScope[] {
  const allowed = new Set(allowedScopes(role, offered));
  return inOrder(new Set(granted.filter((scope) => allowed.has(scope))));
}

/**
 * Parses the OAuth `scope` parameter: words separated by single or repeated spaces, duplicates merged, in order of
 * `MCP_SCOPES`. A word that is not offered (unknown, or reserved like `admin`), or no word at all, gives null: the
 * server never grants what it does not list in `scopes_supported`. An absent parameter means every offered scope.
 */
export function parseScopeString(
  value: string | undefined,
  offered: readonly McpScope[] = OFFERED_SCOPES,
): McpScope[] | null {
  if (value === undefined) return inOrder(new Set(offered));
  const words = value.split(' ').filter((word) => word !== '');
  if (words.length === 0) return null;
  const found = new Set<McpScope>();
  for (const word of words) {
    const scope = offered.find((candidate) => candidate === word);
    if (scope === undefined) return null;
    found.add(scope);
  }
  return inOrder(found);
}
