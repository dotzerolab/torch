// The one route that opens a file an import copied into a text.
//
//   GET /w/:ws/files/:fileId   -> 302   (?inline=1 for a stored raster image)
//
// The answer is a redirect to a signed address of 60 seconds in our storage, minted per request after the access check;
// or, while the file has not arrived, to the source's own copy. Nothing is cached (`no-store`) and the redirect carries
// `Referrer-Policy: no-referrer`, so the address stays out of caches and out of the Referer of whatever it loads.
// A refusal is a 404 whatever the reason (see `embedded.ts`).
import { Hono } from 'hono';
import type { Orm } from '../../db.ts';
import type { FileStorage } from '../../files/storage.ts';
import { errorResponse } from '../../issues/errors.ts';
import { actorOf, NO_STORE } from '../../issues/http.ts';
import type { ActorResolver } from '../../permissions/load-actor.ts';
import { type ImportHttp, LINEAR_HTTP } from '../phase.ts';
import { readEmbeddedFile } from './embedded.ts';

export type EmbeddedFileRouteDeps = {
  orm: Orm;
  auth: ActorResolver;
  files?: FileStorage;
  /** The hosts a file may still be opened at; the source's own, from `phase.ts`, unless a test says otherwise. */
  http?: ImportHttp;
};

export function createEmbeddedFileRoutes(deps: EmbeddedFileRouteDeps): Hono {
  const routes = new Hono();
  const http = deps.http ?? LINEAR_HTTP;

  routes.get('/w/:workspaceId/files/:fileId', async (c) => {
    const actor = await actorOf(c, deps.auth);
    if (actor instanceof Response) return actor;
    const result = await readEmbeddedFile(
      deps.orm,
      deps.files,
      http,
      actor,
      c.req.param('fileId'),
      {
        inline: c.req.query('inline') === '1',
      },
    );
    if (!result.ok) return errorResponse(result);
    return new Response(null, {
      status: 302,
      headers: { Location: result.value.url, ...NO_STORE, 'Referrer-Policy': 'no-referrer' },
    });
  });

  return routes;
}
