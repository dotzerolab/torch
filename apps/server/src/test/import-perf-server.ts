// The server of `pnpm import:perf`: the app and the import runner of this checkout in a process of their own, as
// `main.ts` puts them together, so its memory is the server's alone. The one difference: the import reads the stand-in of
// the source, whose address arrives in IMPORT_PERF_SOURCE. It reports its resident memory on its output. Tests only.
import { writeSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { loadBrand } from '@torch/shared/brand';
import { createApp } from '../app.ts';
import { createSessionActorResolver } from '../auth/resolver.ts';
import { createDb } from '../db.ts';
import { readStorageConfig } from '../files/config.ts';
import { createS3Storage } from '../files/storage.ts';
import { createImportPhases } from '../import/phases.ts';
import { startImportRunner } from '../import/runs/runner.ts';
import { createMemoryMailer } from '../mail/mailer.ts';
import { readSecretsConfig } from '../secrets/config.ts';
import { createAccessBus } from '../sync/access-bus.ts';
import { readElectricConfig } from '../sync/config.ts';
import { httpToStandIn, type StandInAddress } from './linear/server.ts';

const given = process.env.IMPORT_PERF_SOURCE;
if (given) {
  const source = JSON.parse(given) as StandInAddress;
  const http = httpToStandIn(source);
  const appUrl = process.env.APP_URL ?? '';
  const secrets = readSecretsConfig(process.env);
  const storage = readStorageConfig(process.env);
  if (!secrets.key || !storage) throw new Error('SECRETS_KEY and S3_* are needed');
  const files = createS3Storage(storage);
  const db = createDb(process.env.DATABASE_URL ?? '');
  const accessBus = createAccessBus();
  const app = createApp({
    brand: loadBrand(process.env),
    db,
    config: { appUrl, trustProxy: false },
    auth: createSessionActorResolver({ orm: db.orm, appUrl }),
    electric: readElectricConfig(process.env),
    // The sign-in routes, the session check among them, are mounted only with a mailer.
    mailer: createMemoryMailer(),
    files,
    secrets,
    importHttp: http,
    accessBus,
  });
  serve({ fetch: app.fetch, port: Number(process.env.PORT) });
  startImportRunner({
    orm: db.orm,
    secrets,
    http,
    storage: files,
    accessBus,
    phases: createImportPhases({
      limits: { maxFileBytes: secrets.maxFileBytes, maxTotalBytes: secrets.maxTotalBytes },
    }),
    log: (event) => writeSync(1, `${JSON.stringify({ import: event })}\n`),
  });
  setInterval(() => writeSync(1, `${JSON.stringify({ rss: process.memoryUsage.rss() })}\n`), 250);
}
