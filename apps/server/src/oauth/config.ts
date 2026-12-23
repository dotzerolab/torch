// MCP and OAuth settings from the environment. A malformed value stops the server at startup instead of failing on the
// first request; the messages name variables only, never a value (the signing key is a secret).

export type McpConfig = {
  /** MCP_ENABLED: false turns `/mcp`, `/oauth/*` and the two metadata documents off (404). */
  enabled: boolean;
  /** OAUTH_SIGNING_KEY decoded (at least 32 bytes), or null: without it `/oauth/*` and the metadata documents are off. */
  signingKey: Uint8Array | null;
  /** MCP_ALLOWED_ORIGINS: the only browser origins `/mcp` accepts; empty by default. */
  allowedOrigins: readonly string[];
};

export class McpConfigError extends Error {
  override name = 'McpConfigError';
}

const MIN_KEY_BYTES = 32;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
// The origin of a web page: scheme, host and an optional port, nothing else.
const ORIGIN = /^https?:\/\/[^/?#@\s]+$/;

function readEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw === '') return true;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new McpConfigError('MCP_ENABLED must be "true" or "false"');
}

function readKey(raw: string | undefined): Uint8Array | null {
  if (raw === undefined || raw === '') return null;
  const fail = () =>
    new McpConfigError(
      `OAUTH_SIGNING_KEY must be base64url (no padding) and decode to at least ${MIN_KEY_BYTES} bytes`,
    );
  if (!BASE64URL.test(raw)) throw fail();
  const bytes = new Uint8Array(Buffer.from(raw, 'base64url'));
  if (bytes.length < MIN_KEY_BYTES) throw fail();
  return bytes;
}

function readOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const origins: string[] = [];
  for (const entry of raw.split(',')) {
    const origin = entry.trim();
    let valid = ORIGIN.test(origin);
    if (valid) {
      try {
        valid = new URL(origin).origin === origin;
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      throw new McpConfigError(
        'MCP_ALLOWED_ORIGINS must be a comma-separated list of origins such as https://app.example.test (no path)',
      );
    }
    origins.push(origin);
  }
  return origins;
}

export function readMcpConfig(env: Record<string, string | undefined>): McpConfig {
  return {
    enabled: readEnabled(env.MCP_ENABLED),
    signingKey: readKey(env.OAUTH_SIGNING_KEY),
    allowedOrigins: readOrigins(env.MCP_ALLOWED_ORIGINS),
  };
}
