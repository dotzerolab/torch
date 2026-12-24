import type { McpScope } from '@torch/shared/mcp-scopes';

/** Catalog key of the short name of a scope ("Read"); the long sentence is `oauth.scope.<scope>`, the consent page's. */
export const scopeNameKey = (scope: McpScope): string => `connectApp.scope.name.${scope}`;
export const scopeSentenceKey = (scope: McpScope): string => `oauth.scope.${scope}`;
