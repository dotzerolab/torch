// Test harness of the authorization flow: the OAuth routes of one instance over a test database, a movable clock, and
// the few helpers every test of the flow needs (a registered client, a PKCE pair, a form post, a cookie). Everything
// is generated at run time: keys, secrets, verifiers.
import { createHash, randomBytes } from 'node:crypto';
import type { Brand } from '@torch/shared/brand';
import { member } from '@torch/shared/db/schema';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Db } from '../db.ts';
import { readHandoffLimits } from '../handoffs/files/limits.ts';
import { TOOLS } from '../mcp/registry.ts';
import { createMcpRoutes } from '../mcp/route.ts';
import { testBrand } from '../test/auth-app.ts';
import type { fetchClientMetadata } from './cimd.ts';
import { type AuthMethod, createDcrClientId } from './clients.ts';
import type { McpConfig } from './config.ts';
import { createOAuthRoutes } from './routes.ts';
import { oauthUrls } from './urls.ts';

export type TestOptions = {
  appUrl?: string;
  brand?: Brand;
  cimd?: typeof fetchClientMetadata;
  offered?: readonly McpScope[];
  allowedOrigins?: string[];
  trustProxy?: boolean;
  config?: Partial<McpConfig>;
};

export type CallOptions = {
  cookie?: string;
  headers?: Record<string, string>;
  /** Form fields, sent urlencoded; a field given as an array is sent once per item. */
  form?: Record<string, string | string[]>;
  /** A raw body, with its content type. */
  raw?: { body: string; type: string };
  /** `null` sends no Origin; by default a POST carries the instance's own. */
  origin?: string | null;
  ip?: string;
};

export function pkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function createOAuthTestApp(db: Db, opts: TestOptions = {}) {
  const appUrl = opts.appUrl ?? 'http://app.example.test';
  const clock = { at: Date.now() };
  const now = () => new Date(clock.at);
  const key = opts.config?.signingKey ?? new Uint8Array(randomBytes(48));
  const config: McpConfig = {
    enabled: true,
    signingKey: key,
    allowedOrigins: opts.allowedOrigins ?? [],
    ...opts.config,
  };
  const app = new Hono();
  app.route(
    '/',
    createOAuthRoutes({
      orm: db.orm,
      config,
      appUrl,
      brand: opts.brand ?? testBrand,
      trustProxy: opts.trustProxy ?? false,
      now,
      cimd: opts.cimd,
      offered: opts.offered,
    }),
  );
  // The resource the tokens are for, so a flow can begin where a real client does: at the challenge of `/mcp`.
  app.route(
    '/',
    createMcpRoutes({
      orm: db.orm,
      config,
      appUrl,
      brand: opts.brand ?? testBrand,
      storage: undefined,
      handoffLimits: readHandoffLimits({}),
      tools: TOOLS,
      now,
    }),
  );
  const urls = oauthUrls(appUrl);
  const origin = urls.issuer;

  async function call(method: string, path: string, o: CallOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { ...o.headers };
    if (o.cookie) headers.cookie = o.cookie;
    let body: string | undefined;
    if (o.form) {
      const params = new URLSearchParams();
      for (const [name, value] of Object.entries(o.form)) {
        for (const item of Array.isArray(value) ? value : [value]) params.append(name, item);
      }
      body = params.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else if (o.raw) {
      body = o.raw.body;
      headers['content-type'] = o.raw.type;
    }
    const sent = o.origin === undefined ? (method === 'GET' ? null : origin) : o.origin;
    if (sent !== null) headers.origin = sent;
    return app.request(
      `${origin}${path}`,
      { method, headers, body },
      { incoming: { socket: { remoteAddress: o.ip ?? '203.0.113.5' } } },
    );
  }

  /** A registered (sealed) client, as `/oauth/register` makes one. */
  function dcr(input: { name?: string; redirectUris?: string[]; authMethod?: AuthMethod } = {}) {
    return createDcrClientId(
      key,
      {
        name: input.name ?? 'Example client',
        redirectUris: input.redirectUris ?? ['https://client.example.test/callback'],
        authMethod: input.authMethod ?? 'none',
      },
      now(),
    );
  }

  return {
    app,
    key,
    config,
    urls,
    appUrl,
    origin,
    clock,
    now,
    call,
    get: (path: string, o?: CallOptions) => call('GET', path, o),
    post: (path: string, o?: CallOptions) => call('POST', path, o),
    dcr,
  };
}
export type OAuthTestApp = ReturnType<typeof createOAuthTestApp>;

/** `name=value` of the cookie a response sets under `name`, or undefined. */
export function cookieFrom(response: Response, name: string): string | undefined {
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';')[0] ?? '';
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return undefined;
}

/** The `Set-Cookie` header of a response for one cookie name, whole. */
export function setCookieHeader(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((header) => header.startsWith(`${name}=`));
}

/**
 * Runs `during` while another transaction holds the person's row (`for no key update`, the lock every writer of their
 * credentials takes), lets `work` change things inside that transaction, and commits it only once `during` has had time
 * to reach the lock and wait there. It is the shape of a deactivation, a demotion or a sign-out that lands between the
 * check a request made and the transaction that acts on it.
 */
export async function whileHolding<T>(
  db: Db,
  person: { workspaceId: string; memberId: string },
  work: (tx: Parameters<Parameters<Db['orm']['transaction']>[0]>[0]) => Promise<void>,
  during: () => Promise<T>,
  /** Runs while `during` is waiting for the lock, before the holder lets go. */
  midway?: () => Promise<void>,
): Promise<T> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready = () => {};
  const held = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const holder = db.orm.transaction(async (tx) => {
    await tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.workspaceId, person.workspaceId), eq(member.id, person.memberId)))
      .for('no key update');
    await work(tx);
    ready();
    await gate;
  });
  await held;
  const pending = during();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await midway?.();
  release();
  await holder;
  return pending;
}
