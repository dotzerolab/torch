// A server process of its own for the tests that kill one: the import runner of this checkout on a test's database and
// storage, against the stand-in that lives in the test's process. It can be told to kill itself (SIGKILL, so nothing is
// tidied up) or to stall (SIGSTOP) at one exact place. Tests only; it takes its job from IMPORT_CHILD.
import { writeSync } from 'node:fs';
import type { ImportPhase } from '@torch/shared/import-access';
import { sql } from 'drizzle-orm';
import { createDb } from '../../db.ts';
import { readStorageConfig } from '../../files/config.ts';
import { createS3Storage, type FileStorage } from '../../files/storage.ts';
import { createFilesPhase } from '../../import/files/phase.ts';
import { freeingTextLookups, textOfStaged } from '../../import/files/text-of.ts';
import type { Phase } from '../../import/phase.ts';
import { createImportPhases } from '../../import/phases.ts';
import { createImportRunner } from '../../import/runs/runner.ts';
import { createClosePhase } from '../../import/write/close.ts';
import { createWritePhase } from '../../import/write/phase.ts';
import { createPublishPhase } from '../../import/write/publish.ts';
import { createAccessBus } from '../../sync/access-bus.ts';
import { httpToStandIn, type StandInAddress } from './server.ts';

/**
 * Where the process stops, counting from 1: a `save` of a phase (made inside the batch's transaction when the phase has
 * one, so what it wrote is not committed), a commit (`after`), the start of an upload, or the end of a phase.
 */
export type Stop = {
  phase: ImportPhase;
  at: 'save' | 'after' | 'upload' | 'end';
  n: number;
  how: 'kill' | 'stall';
};

export type ChildJob = {
  databaseUrl: string;
  secretsKey: string;
  maxFileBytes: number;
  maxTotalBytes: number;
  http: StandInAddress;
  /** The process ends when every one of these runs has ended. */
  runIds: string[];
  stop?: Stop;
};

/** One line the test reads, written before anything else can happen. */
const say = (line: unknown) => writeSync(1, `${JSON.stringify(line)}\n`);

async function main(job: ChildJob): Promise<void> {
  const db = createDb(job.databaseUrl);
  const config = readStorageConfig(process.env);
  if (!config) throw new Error('the child needs the storage of the tests');
  const s3 = createS3Storage(config);
  const limits = { maxFileBytes: job.maxFileBytes, maxTotalBytes: job.maxTotalBytes };
  const http = httpToStandIn(job.http);

  let count = 0;
  const reached = (at: Stop['at'], phase: ImportPhase) => {
    const stop = job.stop;
    if (!stop || stop.at !== at || stop.phase !== phase || ++count !== stop.n) return false;
    say({ stopping: stop });
    process.kill(process.pid, stop.how === 'kill' ? 'SIGKILL' : 'SIGSTOP');
    return true;
  };

  const storage: FileStorage = {
    ...s3,
    async put(input) {
      const stop = job.stop;
      // While the bytes are on their way: the upload has started and has not been answered.
      if (stop?.at === 'upload' && ++count === stop.n) {
        setTimeout(() => {
          say({ stopping: stop });
          process.kill(process.pid, 'SIGKILL');
        }, 2);
      }
      return s3.put(input);
    },
  };

  const phases: Record<ImportPhase, Phase> = {
    ...createImportPhases({ limits }),
    write: createWritePhase({ afterBatch: () => void reached('after', 'write') }),
    publish: createPublishPhase({ afterTeam: () => void reached('after', 'publish') }),
    files: freeingTextLookups(createFilesPhase({ textOf: textOfStaged, limits })),
    close: createClosePhase({ afterStaging: () => void reached('after', 'close') }),
  };
  const stoppable = Object.fromEntries(
    Object.entries(phases).map(([name, phase]) => {
      const step: Phase = async (ctx) => {
        await phase({
          ...ctx,
          save: async (position, progress, tx) => {
            await ctx.save(position, progress, tx);
            reached('save', name as ImportPhase);
          },
        });
        reached('end', name as ImportPhase);
      };
      return [name, step];
    }),
  ) as Record<ImportPhase, Phase>;

  const runner = createImportRunner({
    orm: db.orm,
    secrets: {
      key: new Uint8Array(Buffer.from(job.secretsKey, 'base64url')),
      ...limits,
    },
    http,
    storage,
    accessBus: createAccessBus(),
    phases: stoppable,
    // Short, so the next process takes a dead one's run over at once; a server waits a minute.
    leaseMs: 1_500,
    renewEveryMs: 200,
    retryAfterMs: 0,
    log: say,
  });

  const ids = sql.join(
    job.runIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  for (;;) {
    await runner.pass();
    const open = await db.orm.execute(
      sql`select 1 from import_run where id in (${ids}) and status not in ('done', 'failed')`,
    );
    if (open.rows.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await db.close();
}

const job = process.env.IMPORT_CHILD;
if (job) {
  main(JSON.parse(job) as ChildJob).then(
    () => process.exit(0),
    (error) => {
      say({ failed: String(error?.stack ?? error) });
      process.exit(1);
    },
  );
}
