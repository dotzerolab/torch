// Records the statements a pool sends to the database, in order, and can run something on the same connection just
// before one of them. Tests use it to pin what a transaction starts with and to cancel a statement for real (a
// `pg_sleep` under the transaction's own statement timeout), so the code under test sees the genuine database error.
import type pg from 'pg';

export type RecordedStatement = { text: string; values: unknown[] };

export type StatementSpy = {
  statements: RecordedStatement[];
  /** Puts the pool back. Connections that were already wrapped keep a pass-through. */
  stop(): void;
};

type RunOnConnection = (sql: string) => Promise<unknown>;

export function spyOnPool(
  pool: pg.Pool,
  options: {
    /** Runs on the connection before a statement; an error it throws is the statement's error. */
    before?: (text: string, run: RunOnConnection) => Promise<void>;
  } = {},
): StatementSpy {
  const statements: RecordedStatement[] = [];
  let active = true;
  const wrapped = new WeakSet<object>();
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;

  const wrap = (client: pg.PoolClient) => {
    if (wrapped.has(client)) return;
    wrapped.add(client);
    const query = (client.query as (...args: unknown[]) => unknown).bind(client);
    (client as { query: unknown }).query = (...args: unknown[]) => {
      if (!active) return query(...args);
      const first = args[0] as string | { text: string; values?: unknown[] };
      const text = typeof first === 'string' ? first : first.text;
      const values = Array.isArray(args[1])
        ? (args[1] as unknown[])
        : ((typeof first === 'string' ? undefined : first.values) ?? []);
      statements.push({ text, values });
      if (!options.before || typeof args.at(-1) === 'function') return query(...args);
      return options
        .before(text, (sql) => query(sql) as Promise<unknown>)
        .then(() => query(...args));
    };
  };

  (pool as { connect: unknown }).connect = (...args: unknown[]) => {
    const callback = args[0];
    if (typeof callback === 'function') {
      return connect(
        (error: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => {
          if (client) wrap(client);
          callback(error, client, done);
        },
      );
    }
    return (connect() as Promise<pg.PoolClient>).then((client) => {
      wrap(client);
      return client;
    });
  };

  return {
    statements,
    stop() {
      active = false;
      (pool as { connect: unknown }).connect = connect;
    },
  };
}
