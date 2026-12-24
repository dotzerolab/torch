// The shape every step of a run has: it gets a context and does its work, saving where it is as it goes, so a run that
// is stopped at any moment picks up from the last save. A phase never reads the key itself; it asks `key()` when it
// needs to call the source, and the key is not kept anywhere in the context.
import type { ImportRunRow } from '@torch/shared/db/schema';
import type { ImportNote, ImportOptions, ImportProgress } from '@torch/shared/import-access';
import type { Orm, Tx } from '../db.ts';
import type { FileStorage } from '../files/storage.ts';
import type { AccessNotifier } from '../sync/access-bus.ts';

export type ImportHttp = {
  apiUrl: string;
  /** Hosts a file may be fetched from. Anything else is refused before a request is made. */
  fileHosts: readonly string[];
  /** Test code only: a certificate authority for a stand-in server on this machine. Never set in production. */
  localTest?: { ca?: string };
};

/** The one place the real source's addresses are written. Not read from the environment, not changeable. */
export const LINEAR_HTTP: ImportHttp = Object.freeze({
  apiUrl: 'https://api.linear.app/graphql',
  fileHosts: Object.freeze(['uploads.linear.app']),
});

export type PhaseContext = {
  orm: Orm;
  run: ImportRunRow;
  options: ImportOptions;
  http: ImportHttp;
  storage: FileStorage | undefined;
  accessBus: AccessNotifier | undefined;
  /** The key of the source, opened for this call. Rejects when it has expired or been removed. */
  key(): Promise<string>;
  now(): Date;
  /** Set when the run is canceled, paused or the server is stopping: a phase returns soon after. */
  signal: AbortSignal;
  /** Keeps where the run is (and optionally progress), in the transaction given or in its own. */
  save(
    position: Record<string, unknown>,
    progress: Partial<ImportProgress>,
    tx?: Tx,
  ): Promise<void>;
  /** Adds lines to the report, in the transaction given or in its own. */
  note(notes: ImportNote[], tx?: Tx): Promise<void>;
};

export type Phase = (ctx: PhaseContext) => Promise<void>;
