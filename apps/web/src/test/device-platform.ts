// An in-memory device for the persistence tests: OPFS root, IndexedDB names and one real SQLite database per file.
import { DatabaseSync } from 'node:sqlite';
import type { StoragePlatform } from '../sync/persistence.ts';

/** An in-memory OPFS root, IndexedDB name list and SQLite engine (one real database per file name). */
export function fakePlatform() {
  const files = new Set<string>();
  const indexedDbs = new Set<string>();
  const databases = new Map<string, DatabaseSync>();
  let pending: string[] = [];
  const stuck = new Set<string>();
  const platform: StoragePlatform = {
    pendingWipes: {
      read: () => pending,
      write: (prefixes) => {
        pending = prefixes;
      },
    },
    root: async () => ({
      async *keys() {
        yield* [...files];
      },
      removeEntry: async (name) => {
        // A file another tab still holds cannot be removed.
        if (stuck.has(name)) throw new Error('in use');
        files.delete(name);
        databases.get(name)?.close();
        databases.delete(name);
      },
    }),
    indexedDbNames: async () => [...indexedDbs],
    deleteIndexedDb: async (name) => {
      indexedDbs.delete(name);
    },
    openDatabase: async (name) => {
      files.add(name);
      files.add(`${name}-journal`);
      const sqlite = databases.get(name) ?? new DatabaseSync(':memory:');
      databases.set(name, sqlite);
      return {
        execute: async <TRow>(sql: string, params: ReadonlyArray<unknown> = []) =>
          sqlite.prepare(sql).all(...(params as never[])) as unknown as ReadonlyArray<TRow>,
        close: () => {},
      };
    },
  };
  return { platform, files, indexedDbs, databases, stuck, pending: () => pending };
}
