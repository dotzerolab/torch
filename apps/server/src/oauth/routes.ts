// The OAuth endpoints and metadata documents of one instance. The authorization, token and revocation handlers
// are registered here too, next to the discovery routes.
//
// Off means absent: with MCP switched off (`MCP_ENABLED=false`) no route here exists, and without OAUTH_SIGNING_KEY the
// metadata documents and registration do not exist either (nothing they promise could be honoured), so a request gets
// the same 404 as for any unknown path.
import type { Brand } from '@torch/shared/brand';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { Hono } from 'hono';
import type { Orm } from '../db.ts';
import { createAuthorizeRoutes } from './authorize.ts';
import { fetchClientMetadata } from './cimd.ts';
import { resolveClient } from './clients.ts';
import type { McpConfig } from './config.ts';
import { oauthCors } from './cors.ts';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata.ts';
import { createRegisterRoute } from './register.ts';
import { createRevokeRoute } from './revoke.ts';
import { createTokenRoute } from './token.ts';
import { oauthUrls } from './urls.ts';

export type OAuthRoutesDeps = {
  orm: Orm;
  config: McpConfig;
  appUrl: string;
  brand: Brand;
  trustProxy: boolean;
  now?: () => Date;
  /** Fetches a client metadata document; tests replace it. */
  cimd?: typeof fetchClientMetadata;
  /** The scopes this instance offers; only a test passes anything but the default. */
  offered?: readonly McpScope[];
};

// Public documents: any page or tool may read them, and they change only when the configuration does.
const PUBLIC_DOCUMENT_HEADERS = {
  'Cache-Control': 'public, max-age=300',
  'Access-Control-Allow-Origin': '*',
};

export function createOAuthRoutes(deps: OAuthRoutesDeps): Hono {
  const app = new Hono();
  if (!deps.config.enabled || !deps.config.signingKey) return app;

  const urls = oauthUrls(deps.appUrl);
  const resource = protectedResourceMetadata(urls, deps.brand);
  const server = authorizationServerMetadata(urls);

  // The same document at both addresses: a client may ask for the one built from the resource path (`/mcp`) or the root.
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
  ]) {
    app.get(path, (c) => c.json(resource, 200, PUBLIC_DOCUMENT_HEADERS));
  }
  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json(server, 200, PUBLIC_DOCUMENT_HEADERS),
  );

  // The endpoints a web page of an allowed origin may call (and only those).
  for (const path of ['/oauth/register', '/oauth/token', '/oauth/revoke']) {
    app.use(path, oauthCors(deps.config.allowedOrigins));
  }

  app.route(
    '/oauth',
    createRegisterRoute({ config: deps.config, trustProxy: deps.trustProxy, now: deps.now }),
  );

  const now = deps.now ?? (() => new Date());
  const key = deps.config.signingKey;
  const resolve = (clientId: string) =>
    resolveClient(clientId, { key, cimd: deps.cimd ?? fetchClientMetadata, now });
  app.route(
    '/oauth',
    createTokenRoute({
      orm: deps.orm,
      key,
      urls,
      trustProxy: deps.trustProxy,
      now,
      resolveClient: resolve,
      offered: deps.offered,
    }),
  );
  app.route(
    '/oauth',
    createRevokeRoute({
      orm: deps.orm,
      key,
      urls,
      trustProxy: deps.trustProxy,
      now,
      resolveClient: resolve,
    }),
  );
  app.route(
    '/oauth',
    createAuthorizeRoutes({
      orm: deps.orm,
      key,
      urls,
      appUrl: deps.appUrl,
      brand: deps.brand,
      trustProxy: deps.trustProxy,
      now,
      resolveClient: resolve,
      offered: deps.offered,
    }),
  );
  return app;
}
