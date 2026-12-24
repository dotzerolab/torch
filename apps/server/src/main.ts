import { serve } from '@hono/node-server';
import { BrandConfigError, loadBrand } from '@torch/shared/brand';
import { createApp } from './app.ts';
import { createSessionActorResolver } from './auth/resolver.ts';
import { startCycleSchedule } from './cycles/schedule.ts';
import { startCleanupSchedule } from './db/cleanup.ts';
import { createDb } from './db.ts';
import { startEmailDispatcher } from './email/schedule.ts';
import { readStorageConfig, StorageConfigError } from './files/config.ts';
import { createS3Storage } from './files/storage.ts';
import { readHandoffLimits } from './handoffs/files/limits.ts';
import { startHandoffRelease } from './handoffs/release.ts';
import { createSmtpMailer } from './mail/mailer.ts';
import { startNotificationConsumer } from './notifications/schedule.ts';
import { McpConfigError, readMcpConfig } from './oauth/config.ts';
import { readSecretsConfig, SecretsConfigError } from './secrets/config.ts';
import { ElectricConfigError, readElectricConfig } from './sync/config.ts';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`PORT must be an integer between 1 and 65535, got "${process.env.PORT}"`);
}

let brand: ReturnType<typeof loadBrand>;
try {
  brand = loadBrand(process.env);
} catch (error) {
  if (!(error instanceof BrandConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

// Sign-in needs a database; its links and cookie flags need the public URL of the web app.
let config: { appUrl: string; trustProxy: boolean } | undefined;
if (process.env.DATABASE_URL) {
  const appUrl = process.env.APP_URL ?? '';
  try {
    if (!/^https?:$/.test(new URL(appUrl).protocol)) throw new Error('not http(s)');
  } catch {
    throw new Error(`APP_URL must be an http(s) URL (e.g. http://localhost:5173), got "${appUrl}"`);
  }
  const trustProxy = process.env.TRUST_PROXY ?? 'false';
  if (trustProxy !== 'true' && trustProxy !== 'false') {
    throw new Error(`TRUST_PROXY must be "true" or "false", got "${trustProxy}"`);
  }
  config = { appUrl, trustProxy: trustProxy === 'true' };
}

let electric: ReturnType<typeof readElectricConfig>;
try {
  electric = readElectricConfig(process.env);
} catch (error) {
  if (!(error instanceof ElectricConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

// Connected clients (MCP and OAuth): the kill switch, the signing key and the allowed browser origins.
let mcp: ReturnType<typeof readMcpConfig>;
try {
  mcp = readMcpConfig(process.env);
} catch (error) {
  if (!(error instanceof McpConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

// Secrets at rest (the key of the tool an import reads from) and the import's size limits. A wrong value stops the server
// here; the message names the variable and never the value. Without SECRETS_KEY the import is off.
let secrets: ReturnType<typeof readSecretsConfig>;
try {
  secrets = readSecretsConfig(process.env);
} catch (error) {
  if (!(error instanceof SecretsConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}
if (!secrets.key) console.info('SECRETS_KEY is not set: the import is off');

// Attachments need object storage. Without S3_ENDPOINT the server runs without them and says so.
let storageConfig: ReturnType<typeof readStorageConfig>;
try {
  storageConfig = readStorageConfig(process.env);
} catch (error) {
  if (!(error instanceof StorageConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}
let handoffLimits: ReturnType<typeof readHandoffLimits>;
try {
  handoffLimits = readHandoffLimits(process.env);
} catch (error) {
  if (!(error instanceof StorageConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}
const files = storageConfig ? createS3Storage(storageConfig) : undefined;
if (!files) console.warn('S3_ENDPOINT is not set: attachments are off');

const db = process.env.DATABASE_URL ? createDb(process.env.DATABASE_URL) : undefined;
const mailer = process.env.SMTP_URL
  ? createSmtpMailer(process.env.SMTP_URL, {
      name: brand.emailSenderName,
      address: brand.emailSenderAddress,
    })
  : undefined;
if (db && !mailer)
  console.warn('SMTP_URL is not set: sign-in emails cannot be sent, sign-in is off');
const auth =
  db && config ? createSessionActorResolver({ orm: db.orm, appUrl: config.appUrl }) : undefined;
// The same resolver feeds the sync proxy and the mutation routes: one session decides what a request may see and change.
const app = createApp({ brand, db, config, mailer, auth, electric, files, handoffLimits, mcp });
const server = serve({ fetch: app.fetch, port });

console.info(`server listening on port ${port}`);

// Expired sign-in tokens, old sessions and dead invitations: once at startup, then every 6 hours (counts are logged).
const stopCleanup = db ? startCleanupSchedule(db.orm, { storage: files }) : undefined;
// Handoffs are held for 60 seconds after a send; this publishes the ones whose window has closed (every few seconds).
const stopHandoffRelease = db ? startHandoffRelease(db.orm) : undefined;
// Notifications are made from the outbox events by this consumer (every 2 seconds), never by the code that changed the thing.
const stopNotifications = db ? startNotificationConsumer(db.orm) : undefined;
// The notification email: sent from the queue the consumer fills (every 5 seconds). It needs SMTP_URL; without it the rows
// stay pending and the dispatcher says once that the email is off.
const stopEmail =
  db && config ? startEmailDispatcher(db.orm, mailer, { brand, appUrl: config.appUrl }) : undefined;
// Cycles: starts, closes and rolls over the cycles whose time has come, and keeps the upcoming ones planned (every minute).
const stopCycles = db ? startCycleSchedule(db.orm) : undefined;

function shutdown() {
  stopCleanup?.();
  stopHandoffRelease?.();
  stopNotifications?.();
  stopEmail?.();
  stopCycles?.();
  server.close(() => {
    void (db ? db.close() : Promise.resolve()).finally(() => process.exit(0));
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
