import type { Brand } from '@torch/shared/brand';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { refreshSessionCookie } from './auth/cookie-refresh.ts';
import { csrfGuard } from './auth/csrf.ts';
import { isSessionResolver } from './auth/resolver.ts';
import { createAuthRoutes } from './auth/routes.ts';
import { buildManifest } from './brand/manifest.ts';
import { createCommentRoutes } from './comments/routes.ts';
import type { Db } from './db.ts';
import { createDocumentRoutes } from './documents/routes.ts';
import { createAttachmentRoutes } from './files/routes.ts';
import type { FileStorage } from './files/storage.ts';
import type { HandoffLimits } from './handoffs/files/limits.ts';
import { readHandoffLimits } from './handoffs/files/limits.ts';
import { createHandoffFileRoutes } from './handoffs/files/routes.ts';
import { createHandoffRoutes } from './handoffs/routes.ts';
import { createPeopleViewRoutes } from './handoffs/team-routes.ts';
import { createEmbeddedFileRoutes } from './import/files/routes.ts';
import type { ImportHttp } from './import/phase.ts';
import { createImportRoutes } from './import/runs/routes.ts';
import { createInviteRoutes } from './invites/routes.ts';
import { createIssueRoutes } from './issues/routes.ts';
import { createLabelRoutes } from './labels/routes.ts';
import type { Mailer } from './mail/mailer.ts';
import { createCompanionRoutes } from './mcp/companion-route.ts';
import { TOOLS } from './mcp/registry.ts';
import { createMcpRoutes } from './mcp/route.ts';
import { createMemberRoutes } from './members/routes.ts';
import { createMentionRoutes } from './mentions/routes.ts';
import { createNotificationRoutes } from './notifications/routes.ts';
import { type McpConfig, readMcpConfig } from './oauth/config.ts';
import { createOAuthRoutes } from './oauth/routes.ts';
import type { ActorResolver } from './permissions/load-actor.ts';
import { createPlanningRoutes } from './planning/routes.ts';
import { createSearchRoutes } from './search/routes.ts';
import type { SecretsConfig } from './secrets/config.ts';
import { createServiceAccountRoutes } from './service-accounts/routes.ts';
import { type AccessBus, createAccessBus } from './sync/access-bus.ts';
import type { ElectricConfig } from './sync/config.ts';
import { checkSyncHealth } from './sync/health.ts';
import { createSyncRoutes } from './sync/routes.ts';
import { createTeamRoutes } from './teams/routes.ts';
import { createTemplateRoutes } from './templates/routes.ts';
import { createMcpAccessRoutes } from './tokens/routes.ts';
import { createV1Routes, isV1Path, V1_PREFIX } from './v1/routes.ts';
import { createViewRoutes } from './views/routes.ts';
import { createWorkflowRoutes } from './workflow/routes.ts';

// Dependencies injected by main.ts (and by tests). Grows as tasks add routes.
export type AppDeps = {
  brand: Brand;
  /** Absent when DATABASE_URL is not set. Routes that query the database need `orm` too. */
  db?: Pick<Db, 'health'> & Partial<Pick<Db, 'orm'>>;
  /** Public URL of the web app and whether a trusted reverse proxy sits in front (see .env.example). */
  config?: { appUrl: string; trustProxy: boolean };
  /** Sends sign-in emails; without it the sign-in routes are not mounted. */
  mailer?: Mailer;
  /** Electric sync service behind the shape proxy (ELECTRIC_URL, ELECTRIC_SECRET). Never exposed to the browser. */
  electric?: ElectricConfig;
  /** Turns a request into the Actor of one workspace (the session cookie in production). Data routes mount only when it is present. */
  auth?: ActorResolver;
  /** Object storage for attachments (S3_ENDPOINT and friends). Absent: the attachment routes answer 503 `storage_unavailable`. */
  files?: FileStorage;
  /** Size limits of handoff files (HANDOFF_MAX_FILE_BYTES, HANDOFF_MAX_TOTAL_BYTES); the defaults when absent. */
  handoffLimits?: HandoffLimits;
  /** MCP and OAuth settings (MCP_ENABLED, OAUTH_SIGNING_KEY, MCP_ALLOWED_ORIGINS). Absent: the defaults, which leave `/oauth` off (no key). */
  mcp?: McpConfig;
  /** The packed local companion; by default the file the build writes beside the server bundle. */
  companionTarball?: string | URL;
  /** SECRETS_KEY and the import limits. Absent, or without a key: the import is off (`GET .../import` says so, the rest is 404). */
  secrets?: SecretsConfig;
  /** Where the import sends the key; the source's own hosts unless a test says otherwise. */
  importHttp?: ImportHttp;
  /** Replaces `fetch` towards Electric in tests. */
  fetchUpstream?: typeof fetch;
  /** Clock for sessions and tokens; tests move it. */
  now?: () => Date;
  /** Ends open shape requests when access changes; created here when absent. Tests pass their own to signal it. */
  accessBus?: AccessBus;
};

// The only surface tests and main.ts rely on; the web framework behind it stays an internal choice.
// `env` is what the Node adapter passes (socket address); tests may omit it.
export type App = { fetch(req: Request, env?: unknown): Promise<Response> };

// The framework instance behind each App, so `listRoutes` can read its routes while the App type stays `{ fetch }`.
const instances = new WeakMap<App, Hono>();

/** One route of an app: the HTTP method and the path pattern as registered (`/api/w/:workspaceId/members`). */
export type RouteInfo = { method: string; path: string };

/**
 * The routes `createApp` registered, one entry per method and path, for a test that every authenticated route has a
 * permission case. Middleware (`use`, registered for every method) is left out; a route that carries its own
 * middleware (the body limit of the issue mutation) is listed once, not once per handler.
 */
export function listRoutes(app: App): RouteInfo[] {
  const instance = instances.get(app);
  if (!instance) throw new Error('listRoutes: this is not an app made by createApp');

  const seen = new Set<string>();
  const routes: RouteInfo[] = [];
  for (const { method, path } of instance.routes) {
    const key = `${method} ${path}`;
    if (method === 'ALL' || seen.has(key)) continue;
    seen.add(key);
    routes.push({ method, path });
  }
  return routes;
}

// Every body this API takes (a sign-in email or token, one issue update) is a few short fields. The limit sits
// in front of every route, so an unauthenticated caller cannot make the process buffer a large body.
const MAX_BODY_BYTES = 16 * 1024;

// The issue, comment and document routes take texts of up to 100000 characters, so each carries its own, larger limit
// (and sits behind the session check before it reads a byte of it); a handoff takes a text of the same size; a template carries a description too, with the limit of an issue.
const LARGE_BODY_PATH =
  /^\/api\/w\/[^/]+\/(issues|comments|documents|templates|handoffs|teams\/[^/]+\/documents)(\/|$)/;

/** The SQLSTATE of a database error: `code` on the error or on the pg error that Drizzle wraps as its cause. */
function databaseCode(error: Error): string | undefined {
  for (const candidate of [error, error.cause]) {
    const code = (candidate as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

export function createApp(deps: AppDeps): App {
  // Cookie-authenticated routes are only safe behind the Origin check, which needs APP_URL: refuse to build an
  // app that would serve them without it, instead of mounting them unguarded.
  if (deps.auth && !deps.config) {
    throw new Error(
      'createApp: "auth" needs "config" (APP_URL), which the CSRF guard is built from',
    );
  }

  const app = new Hono();
  // ONE bus per app: the shape proxy registers its open requests here, the services and the sign-out signal it.
  const accessBus = deps.accessBus ?? createAccessBus();

  // Name and code only. Drizzle's error message carries the SQL and its parameters (emails, token hashes), and
  // Hono's default handler would log all of it and answer text/plain.
  app.onError((error, c) => {
    console.error('unhandled error:', error.name, databaseCode(error) ?? '');
    return c.json({ error: 'internal' }, 500);
  });

  // The three guards below are for the cookie API. `/api/v1` is not part of it: it takes a bearer token and no cookie,
  // so the Origin check has nothing to defend, a session never slides there, and its sub-app applies its own body
  // limits and answers every refusal in its own envelope (v1/routes.ts).
  if (deps.config) {
    const csrf = csrfGuard(deps.config.appUrl);
    app.use('/api/*', (c, next) => (isV1Path(c.req.path) ? next() : csrf(c, next)));
  }
  const smallBodies = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) =>
      c.json({ error: 'invalid_input', message: 'The request body is too large.' }, 413),
  });
  app.use('/api/*', (c, next) =>
    isV1Path(c.req.path) || LARGE_BODY_PATH.test(c.req.path) ? next() : smallBodies(c, next),
  );

  // A session slides forward when it is used; when the resolver says it did for this request, the cookie is sent
  // again with the new lifetime, so a browser in use stays signed in up to the 90-day ceiling.
  if (deps.auth && deps.config && isSessionResolver(deps.auth)) {
    const refresh = refreshSessionCookie(deps.auth, deps.config.appUrl, deps.now);
    app.use('/api/*', (c, next) => (isV1Path(c.req.path) ? next() : refresh(c, next)));
  }

  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.get('/api/brand', (c) => c.json(deps.brand));
  // The installed-app manifest follows the brand, so it is built per request and never cached by the browser.
  app.get('/api/manifest.webmanifest', (c) =>
    c.body(JSON.stringify(buildManifest(deps.brand)), 200, {
      'content-type': 'application/manifest+json',
      'cache-control': 'no-cache',
    }),
  );
  app.get('/health/db', async (c) => {
    if (!deps.db) return c.json({ status: 'error', reason: 'DATABASE_URL is not set' }, 503);
    const health = await deps.db.health();
    return c.json(health, health.status === 'ok' ? 200 : 503);
  });
  app.get('/health/sync', async (c) => {
    const health = await checkSyncHealth(deps.electric);
    return c.json(health, health.status === 'error' ? 503 : 200);
  });

  if (deps.db?.orm && deps.mailer && deps.config) {
    app.route(
      '/api/auth',
      createAuthRoutes({
        orm: deps.db.orm,
        mailer: deps.mailer,
        brand: deps.brand,
        appUrl: deps.config.appUrl,
        trustProxy: deps.config.trustProxy,
        now: deps.now,
        accessBus,
      }),
    );
  }

  // Connected clients: OAuth metadata and registration. Absent unless MCP is on and OAUTH_SIGNING_KEY is set.
  if (deps.db?.orm && deps.config) {
    app.route(
      '/',
      createOAuthRoutes({
        orm: deps.db.orm,
        config: deps.mcp ?? readMcpConfig({}),
        appUrl: deps.config.appUrl,
        brand: deps.brand,
        trustProxy: deps.config.trustProxy,
        now: deps.now,
      }),
    );
  }

  // The local companion, for whoever connects a client: `/mcp/companion.tgz`, a public file.
  app.route(
    '/',
    createCompanionRoutes({
      enabled: (deps.mcp ?? readMcpConfig({})).enabled,
      tarball: deps.companionTarball ?? new URL('./companion.tgz', import.meta.url),
    }),
  );

  // The connected clients' endpoint: `/mcp`, bearer tokens only, outside the cookie API (no CSRF guard, no session).
  if (deps.db?.orm && deps.config) {
    app.route(
      '/',
      createMcpRoutes({
        orm: deps.db.orm,
        config: deps.mcp ?? readMcpConfig({}),
        appUrl: deps.config.appUrl,
        brand: deps.brand,
        storage: deps.files,
        handoffLimits: deps.handoffLimits ?? readHandoffLimits({}),
        tools: TOOLS,
        now: deps.now,
      }),
    );
  }

  // The integrator API: bearer tokens only. It is given the database, never `deps.auth`.
  if (deps.db?.orm) app.route(V1_PREFIX, createV1Routes({ orm: deps.db.orm, now: deps.now }));

  if (deps.db?.orm && deps.auth) {
    app.route('/api', createIssueRoutes({ orm: deps.db.orm, auth: deps.auth }));
    app.route('/api', createCommentRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    const handoffLimits = deps.handoffLimits ?? readHandoffLimits({});
    app.route(
      '/api',
      createHandoffRoutes({
        orm: deps.db.orm,
        auth: deps.auth,
        now: deps.now,
        files: deps.files,
        limits: handoffLimits,
      }),
    );
    app.route(
      '/api',
      createHandoffFileRoutes({
        orm: deps.db.orm,
        auth: deps.auth,
        files: deps.files,
        limits: handoffLimits,
        now: deps.now,
      }),
    );
    app.route('/api', createPeopleViewRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    app.route(
      '/api',
      createNotificationRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }),
    );
    app.route(
      '/api',
      createAttachmentRoutes({ orm: deps.db.orm, auth: deps.auth, files: deps.files }),
    );
    app.route(
      '/api',
      createEmbeddedFileRoutes({ orm: deps.db.orm, auth: deps.auth, files: deps.files }),
    );
    app.route(
      '/api',
      createImportRoutes({
        orm: deps.db.orm,
        auth: deps.auth,
        secrets: deps.secrets ?? { key: null, maxFileBytes: 0, maxTotalBytes: 0 },
        http: deps.importHttp,
        accessBus,
        now: deps.now,
      }),
    );
    app.route('/api', createDocumentRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    app.route('/api', createLabelRoutes({ orm: deps.db.orm, auth: deps.auth }));
    app.route('/api', createViewRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    app.route('/api', createSearchRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    app.route('/api', createMentionRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    app.route('/api', createTemplateRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
    app.route('/api', createWorkflowRoutes({ orm: deps.db.orm, auth: deps.auth }));
    app.route('/api', createMemberRoutes({ orm: deps.db.orm, auth: deps.auth, accessBus }));
    app.route('/api', createServiceAccountRoutes({ orm: deps.db.orm, auth: deps.auth }));
    app.route(
      '/api',
      createMcpAccessRoutes({
        orm: deps.db.orm,
        auth: deps.auth,
        now: deps.now,
        mcp: deps.config
          ? { config: deps.mcp ?? readMcpConfig({}), appUrl: deps.config.appUrl }
          : undefined,
      }),
    );
    app.route('/api', createTeamRoutes({ orm: deps.db.orm, auth: deps.auth, accessBus }));
    app.route('/api', createPlanningRoutes({ orm: deps.db.orm, auth: deps.auth, now: deps.now }));
  }

  if (deps.db?.orm && deps.auth && deps.mailer && deps.config) {
    app.route(
      '/api',
      createInviteRoutes({
        orm: deps.db.orm,
        auth: deps.auth,
        mailer: deps.mailer,
        brand: deps.brand,
        appUrl: deps.config.appUrl,
        trustProxy: deps.config.trustProxy,
        now: deps.now,
        accessBus,
      }),
    );
  }

  if (deps.db?.orm && deps.electric && deps.auth) {
    app.route(
      '/api/sync',
      createSyncRoutes({
        orm: deps.db.orm,
        electric: deps.electric,
        auth: deps.auth,
        fetchUpstream: deps.fetchUpstream,
        accessBus,
      }),
    );
  }

  const created: App = { fetch: async (req, env) => app.fetch(req, env) };
  instances.set(created, app);
  return created;
}
