// A second server for an end-to-end spec of the import screen: the app and the import runner of this checkout, in this
// process, on the database the spec's stack uses, with a master key made now and the stand-in of the source in place of the
// source. The spec's browser sends the import routes here; everything else goes to the stack as usual. Tests only: the
// stand-in listens on the loopback address and nowhere else, and no real address of the source is ever reachable from here.
import { serve } from '@hono/node-server';
import { loadBrand } from '@torch/shared/brand';
import { createApp } from '../app.ts';
import { createSessionActorResolver } from '../auth/resolver.ts';
import { createDb } from '../db.ts';
import { createFakeStorage } from '../files/fake-storage.ts';
import type { FileStorage } from '../files/storage.ts';
import { createImportPhases } from '../import/phases.ts';
import { startImportRunner } from '../import/runs/runner.ts';
import { makeSelfSignedCertificate } from '../oauth/test-tls.ts';
import { createAccessBus } from '../sync/access-bus.ts';
import { testSecrets } from './import-runs.ts';
import { smallWorld } from './linear/fixtures.ts';
import { type FakeLinear, startFakeLinear } from './linear/server.ts';

const FILES_HOST = 'uploads.linear.app';

export type ImportStack = {
  /** Where the import routes of this stack answer. */
  url: string;
  fake: FakeLinear;
  stop(): Promise<void>;
};

/** What a step throws is printed with its text: the runner's own log keeps only the class of the error, on purpose. */
function showFailures(
  phases: ReturnType<typeof createImportPhases>,
): ReturnType<typeof createImportPhases> {
  return Object.fromEntries(
    Object.entries(phases).map(([name, step]) => [
      name,
      async (...args: Parameters<typeof step>) => {
        try {
          return await step(...args);
        } catch (error) {
          console.error(`import-stack: step ${name} threw`, error);
          throw error;
        }
      },
    ]),
  ) as ReturnType<typeof createImportPhases>;
}

export async function startImportStack(options: {
  databaseUrl: string;
  port: number;
  /** The address the browser reaches the web app at: the origin check of the routes expects it. */
  appUrl: string;
  /** Where the files of an import go; in memory otherwise, which a browser cannot load a picture from. */
  storage?: FileStorage;
}): Promise<ImportStack> {
  // Its files are served as the source serves them, under its files' name, which here leads to this machine only: the
  // database takes no other address for a file of an import.
  const { key, cert } = makeSelfSignedCertificate([FILES_HOST]);
  const fake = await startFakeLinear(
    smallWorld(),
    {},
    { filesTls: { key, cert }, filesHost: FILES_HOST },
  );
  const db = createDb(options.databaseUrl);
  const secrets = testSecrets();
  const accessBus = createAccessBus();
  const files = options.storage ?? createFakeStorage();
  const config = { appUrl: options.appUrl, trustProxy: false };
  const app = createApp({
    brand: loadBrand(process.env),
    db,
    config,
    auth: createSessionActorResolver({ orm: db.orm, appUrl: options.appUrl }),
    secrets,
    files,
    importHttp: fake.http,
    accessBus,
  });
  const server = serve({ fetch: app.fetch, port: options.port, hostname: '127.0.0.1' });
  const stopRunner = startImportRunner({
    orm: db.orm,
    secrets,
    http: fake.http,
    storage: files,
    accessBus,
    phases: showFailures(
      createImportPhases({
        limits: { maxFileBytes: secrets.maxFileBytes, maxTotalBytes: secrets.maxTotalBytes },
      }),
    ),
    everyMs: 300,
    log: (event) => console.info('import-stack:', JSON.stringify(event)),
  });
  return {
    url: `http://127.0.0.1:${options.port}`,
    fake,
    async stop() {
      await stopRunner();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fake.stop();
      await db.close();
    },
  };
}
