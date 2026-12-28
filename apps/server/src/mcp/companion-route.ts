// The local companion, served by the instance so its version matches: one file that the build writes beside the server
// bundle. Public, like the sources it is built from; it holds nothing of the instance.
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';

export const COMPANION_PATH = '/mcp/companion.tgz';

export function createCompanionRoutes(deps: { enabled: boolean; tarball: string | URL }): Hono {
  const app = new Hono();
  // Connected clients turned off: no route, the answer of any unknown path.
  if (!deps.enabled) return app;

  app.get(COMPANION_PATH, async (c) => {
    let bytes: Buffer;
    try {
      bytes = await readFile(deps.tarball);
    } catch (error) {
      // Not built (a development server): the same answer as a path that does not exist.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return c.notFound();
      throw error;
    }
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': 'attachment; filename="companion.tgz"',
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  return app;
}
