// POST /mcp: the one door of the connected clients. One request is one call: nothing is remembered between requests (no
// session, no stream), the person and their rights are read again at every call, and the checks run in a fixed order,
// each with its own refusal and its own test:
//
//   0 method          not POST (OPTIONS from a listed origin is the preflight)        -> 405 Allow: POST
//   1 switched off    MCP_ENABLED=false: the route does not exist                      -> 404
//   2 origin          an Origin header that is not listed                              -> 403
//   3 size            a body declared over 1 MiB                                       -> 413
//   4 authentication  a member token in `Authorization: Bearer`, nothing else          -> 401
//   5 rate limit      per token                                                        -> 429 Retry-After
//   - the body        read with a cap (413), parsed (400); a batch, a header that disagrees with the body (400)
//   6 scope gate      `tools/call` of a tool the token's scopes do not include         -> 403 insufficient_scope
//   7 the SDK         identity, instructions and only the tools the scopes allow; tool errors, schemas, protocol
//
// The body is read only after the token is accepted and within its limit: a caller with no credential makes the
// process buffer nothing. A body that declares its size over the cap is refused before that; one that does not (chunked)
// is cut off when the cap is reached.

import { type AuthInfo, createMcpHandler } from '@modelcontextprotocol/server';
import { SERVER_VERSION, serverIdentity, serverInstructions } from '@torch/mcp';
import type { Brand } from '@torch/shared/brand';
import { MCP_SCOPES, OFFERED_SCOPES } from '@torch/shared/mcp-scopes';
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import type { FileStorage } from '../files/storage.ts';
import type { HandoffLimits } from '../handoffs/files/limits.ts';
import type { McpConfig } from '../oauth/config.ts';
import { oauthUrls } from '../oauth/urls.ts';
import { createMemberTokenAuth, type McpCaller } from '../tokens/authenticate.ts';
import { createTokenLimiter } from '../v1/rate-limit.ts';
import { createToolBudget } from './budget.ts';
import { createRateLimitedLogGate, type McpCallRow, recordMcpCall } from './calls.ts';
import { type BoundTool, describeError, type ToolContext } from './context.ts';
import { createToolServer, type RecordCall } from './server.ts';

export const MCP_PATH = '/mcp';
/** The version of this server as a client sees it (the catalogue holds it: the local companion reads it too). */
export const MCP_SERVER_VERSION = SERVER_VERSION;
const MAX_BODY_BYTES = 1024 * 1024;

const CORS_ALLOW_HEADERS =
  'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name';
const CORS_EXPOSE_HEADERS = 'WWW-Authenticate, Retry-After';

// JSON-RPC error codes of the refusals this layer makes itself.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const HEADER_MISMATCH = -32020;

export type McpRouteDeps = {
  orm: Orm;
  config: McpConfig;
  appUrl: string;
  brand: Brand;
  /** Absent when the server runs without object storage. */
  storage: FileStorage | undefined;
  handoffLimits: HandoffLimits;
  tools: readonly BoundTool[];
  now?: () => Date;
  /** Writes one row of the call log. */
  recordCall?: RecordCall;
  /** Which tools a caller sees (default: the scopes decide). Only a test replaces it, to prove the 403 gate alone. */
  toolVisibility?: (caller: McpCaller, def: BoundTool['def']) => boolean;
};

const noStore = { 'Cache-Control': 'no-store' };

const rpcError = (status: number, code: number, message: string, id: unknown = null) =>
  Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers: noStore });

const plain = (status: number, error: string, message: string) =>
  Response.json({ error, message }, { status, headers: noStore });

/** The scopes words in the order of `MCP_SCOPES`, once each. */
const scopeWords = (...lists: readonly (readonly string[])[]): string =>
  MCP_SCOPES.filter((scope) => lists.some((list) => list.includes(scope))).join(' ');

/** The body as text, or null when it is longer than `max` bytes (the stream is cancelled at that point). */
async function readCapped(request: Request, max: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type Parsed = { method: string; id: unknown; params: Record<string, unknown> };

export function createMcpRoutes(deps: McpRouteDeps): Hono {
  const app = new Hono();
  // Off means absent: no route, so the answer is the one for any unknown path.
  if (!deps.config.enabled) return app;

  const now = deps.now ?? (() => new Date());
  const urls = oauthUrls(deps.appUrl);
  const oauthOn = deps.config.signingKey !== null;
  const allowedOrigins = new Set(deps.config.allowedOrigins);
  const auth = createMemberTokenAuth({ orm: deps.orm, now });
  const limit = createTokenLimiter({ now: () => now().getTime() });
  const recordCall: RecordCall = deps.recordCall ?? ((row) => recordMcpCall(deps.orm, row));
  const logRateLimited = createRateLimitedLogGate(now);
  const budget = createToolBudget({ now });
  const known = new Map(deps.tools.map((tool) => [tool.def.name, tool]));

  // The caller of each request, handed to the factory through the `authInfo` object the SDK passes along. Nothing
  // else carries it, and no token is in it.
  const callers = new WeakMap<AuthInfo, McpCaller>();
  const identity = serverIdentity(deps.brand.productName, MCP_SERVER_VERSION);
  const instructions = serverInstructions(deps.brand.productName);
  const contextOf = (caller: McpCaller): ToolContext => ({
    orm: deps.orm,
    actor: caller.actor,
    caller,
    storage: deps.storage,
    handoffLimits: deps.handoffLimits,
    appUrl: deps.appUrl,
    now,
  });

  const handler = createMcpHandler(
    (request) => {
      const caller = request.authInfo ? callers.get(request.authInfo) : undefined;
      // No caller, no server: this can only be a bug, and it must not serve anything.
      if (!caller) throw new Error('mcp: the request has no caller');
      return createToolServer(
        {
          identity,
          instructions,
          context: contextOf,
          record: recordCall,
          budget,
          tools: deps.tools,
          visible: deps.toolVisibility,
        },
        caller,
      );
    },
    {
      legacy: 'stateless',
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (error) => console.error(`mcp transport error: ${describeError(error)}`),
    },
  );

  const challenge = (parts: string[]) =>
    `Bearer ${[...(oauthOn ? [] : ['realm="mcp"']), ...parts].join(', ')}`;
  const metadata = oauthOn ? [`resource_metadata="${urls.protectedResourceMetadata}"`] : [];

  app.onError((error) => {
    console.error(`mcp unhandled error: ${describeError(error)}`);
    return rpcError(500, -32603, 'Internal error.');
  });

  app.all(MCP_PATH, async (c) => {
    const request = c.req.raw;
    const origin = request.headers.get('origin');
    const listed = origin !== null && allowedOrigins.has(origin);
    const withCors = (response: Response): Response => {
      if (!listed) return response;
      const out = new Response(response.body, response);
      out.headers.set('Access-Control-Allow-Origin', origin);
      out.headers.set('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
      out.headers.append('Vary', 'Origin');
      return out;
    };

    // 0: method.
    if (request.method === 'OPTIONS' && listed) {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        },
      });
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: { Allow: 'POST', ...noStore } });
    }

    // 2: origin. A request without an Origin header is no browser page and passes.
    if (origin !== null && !listed)
      return plain(403, 'forbidden_origin', 'This origin is not allowed.');

    // 3: size, as declared.
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > MAX_BODY_BYTES)
      return withCors(plain(413, 'too_large', 'The request is too large.'));

    // 4: authentication. Cookies are not read at all.
    const caller = await auth.authenticate(request);
    if (!caller) {
      const sent = request.headers.has('authorization');
      return withCors(
        new Response(JSON.stringify({ error: 'invalid_token', message: 'Sign in again.' }), {
          status: 401,
          headers: {
            'Content-Type': 'application/json',
            'WWW-Authenticate': challenge([
              ...metadata,
              ...(oauthOn ? [`scope="${scopeWords(OFFERED_SCOPES)}"`] : []),
              ...(sent ? ['error="invalid_token"'] : []),
            ]),
            ...noStore,
          },
        }),
      );
    }

    // 5: rate limit, per token.
    const limited = limit(caller);
    if (!limited.allowed) {
      // The body is not read for a call that is turned away, so the tool is not known: one row a minute says so.
      if (logRateLimited(caller.tokenId)) await recordCall(callRow(caller, '-', 'rate_limited'));
      return withCors(
        new Response(JSON.stringify({ error: 'rate_limited', message: 'Too many requests.' }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': String(limited.retryAfterSeconds),
            ...noStore,
          },
        }),
      );
    }

    // The body: capped while it is read, then parsed. One HTTP request is one message.
    const text = await readCapped(request, MAX_BODY_BYTES);
    if (text === null) return withCors(plain(413, 'too_large', 'The request is too large.'));
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return withCors(rpcError(400, PARSE_ERROR, 'The body is not JSON.'));
    }
    if (Array.isArray(body)) {
      return withCors(
        rpcError(400, INVALID_REQUEST, 'Send one message per request: batches are not supported.'),
      );
    }
    if (typeof body !== 'object' || body === null) {
      return withCors(rpcError(400, INVALID_REQUEST, 'The body is not a JSON-RPC message.'));
    }
    const message = body as { method?: unknown; id?: unknown; params?: unknown };
    const parsed: Parsed = {
      method: typeof message.method === 'string' ? message.method : '',
      id: message.id ?? null,
      params:
        typeof message.params === 'object' &&
        message.params !== null &&
        !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : {},
    };
    const toolName =
      parsed.method === 'tools/call' && typeof parsed.params.name === 'string'
        ? parsed.params.name
        : null;

    // The routing headers are copies of what the body says. A copy that differs is an attempt to be read one way here and
    // another way there: refused, whatever the tool.
    const headerMethod = request.headers.get('mcp-method');
    const headerName = request.headers.get('mcp-name');
    if (
      (headerMethod !== null && headerMethod !== parsed.method) ||
      (parsed.method === 'tools/call' && headerName !== null && headerName !== toolName)
    ) {
      return withCors(
        rpcError(400, HEADER_MISMATCH, 'A routing header does not match the message.', parsed.id),
      );
    }

    // 6: the scope gate, on the name in the body.
    if (toolName !== null) {
      const tool = known.get(toolName);
      if (tool && !caller.scopes.includes(tool.def.scope)) {
        await recordCall(callRow(caller, tool.def.name, 'refused'));
        return withCors(
          new Response(
            JSON.stringify({
              error: 'insufficient_scope',
              message: 'The token lacks the scope this tool needs.',
            }),
            {
              status: 403,
              headers: {
                'Content-Type': 'application/json',
                'WWW-Authenticate': challenge([
                  'error="insufficient_scope"',
                  `scope="${scopeWords(caller.scopes, [tool.def.scope])}"`,
                  ...metadata,
                ]),
                ...noStore,
              },
            },
          ),
        );
      }
    }

    // A call the SDK will turn away (an unknown tool, arguments the schema refuses) never reaches the tool wrapper, so it
    // is logged here. An unknown tool is logged as "unknown": the name is whatever the client typed.
    if (toolName !== null) {
      const tool = known.get(toolName);
      if (!tool) {
        await recordCall(callRow(caller, 'unknown', 'tool_error'));
      } else if (!tool.def.input.safeParse(parsed.params.arguments ?? {}).success) {
        await recordCall(callRow(caller, tool.def.name, 'tool_error'));
      }
    }

    // 7: the SDK. The body was read here, so the request is rebuilt around the text and the parsed message is passed too.
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    const forwarded = new Request(request.url, { method: 'POST', headers, body: text });
    const authInfo: AuthInfo = {
      token: '',
      clientId: caller.clientName,
      scopes: caller.scopes,
    };
    callers.set(authInfo, caller);
    const response = await handler.fetch(forwarded, { authInfo, parsedBody: body });
    const out = new Response(response.body, response);
    out.headers.set('Cache-Control', 'no-store');
    return withCors(out);
  });

  return app;
}

function callRow(caller: McpCaller, tool: string, outcome: McpCallRow['outcome']): McpCallRow {
  return {
    workspaceId: caller.actor.workspaceId,
    memberId: caller.actor.memberId,
    tokenId: caller.tokenId,
    grantId: caller.grantId,
    clientName: caller.clientName,
    tool,
    outcome,
    durationMs: 0,
  };
}
