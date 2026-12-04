import type { Page } from '@playwright/test';

// What the page keeps of a workspace on the device, read from the real browser storage (OPFS and IndexedDB) and, for
// the rows, through the page's own copy of the store module (the dev server hands out one module instance per URL, so
// this is the same open store the app reads and writes).
const STORE_MODULE = '/src/sync/persistence.ts';

/** Every OPFS entry and IndexedDB database name of the page's origin. */
export function storageNames(page: Page): Promise<{ opfs: string[]; indexedDb: string[] }> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const opfs: string[] = [];
    // `keys()` is part of the async iterable directory handle, which the DOM typings do not declare yet.
    for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
      opfs.push(name);
    }
    const databases = (await indexedDB.databases?.()) ?? [];
    return { opfs, indexedDb: databases.flatMap((db) => (db.name ? [db.name] : [])) };
  });
}

/**
 * How many rows of collections whose id starts with `idPrefix` the open store of the workspace holds (a first copy still
 * being written does not count: until it ends whole the next visit would not find it).
 */
export function persistedRowCount(
  page: Page,
  workspaceId: string,
  idPrefix: string,
): Promise<number> {
  return page.evaluate(
    async ({ module, workspaceId, idPrefix }) => {
      const { openWorkspaceStore } = await import(/* @vite-ignore */ module);
      const { database } = await openWorkspaceStore(workspaceId);
      // No registry yet: nothing was persisted so far. A first copy that is still being written is marked (the page removes
      // it when it was cut short), so its rows are not on the device yet as far as the next visit is concerned.
      const registered: { table_name: string }[] = await database
        .execute(
          'SELECT table_name FROM collection_registry WHERE collection_id LIKE ? AND collection_id NOT IN (SELECT collection_id FROM copy_pending)',
          [`${idPrefix}%`],
        )
        .catch(() =>
          // No mark table yet: no copy was ever started.
          database
            .execute('SELECT table_name FROM collection_registry WHERE collection_id LIKE ?', [
              `${idPrefix}%`,
            ])
            .catch(() => []),
        );
      let total = 0;
      for (const { table_name } of registered) {
        // A table dropped between the two reads (a delete is running) holds no rows.
        const [row] = await database
          .execute(`SELECT COUNT(*) AS n FROM "${table_name.replaceAll('"', '""')}"`)
          .catch(() => [{ n: 0 }]);
        total += Number(row.n);
      }
      return total;
    },
    { module: STORE_MODULE, workspaceId, idPrefix },
  );
}

/** The ids of every collection the open store of the workspace has registered. */
export function persistedCollections(page: Page, workspaceId: string): Promise<string[]> {
  return page.evaluate(
    async ({ module, workspaceId }) => {
      const { openWorkspaceStore } = await import(/* @vite-ignore */ module);
      const { database } = await openWorkspaceStore(workspaceId);
      const rows: { collection_id: string }[] = await database
        .execute('SELECT collection_id FROM collection_registry ORDER BY collection_id')
        .catch(() => []);
      return rows.map((row) => row.collection_id);
    },
    { module: STORE_MODULE, workspaceId },
  );
}

/** Runs the page's own `deleteTeamRows` (what the registry calls when a team is lost). */
export function deleteTeamRowsInPage(
  page: Page,
  workspaceId: string,
  teamId: string,
): Promise<void> {
  return page.evaluate(
    async ({ module, workspaceId, teamId }) => {
      const { deleteTeamRows } = await import(/* @vite-ignore */ module);
      await deleteTeamRows(workspaceId, teamId);
    },
    { module: STORE_MODULE, workspaceId, teamId },
  );
}

/** How many rows the page itself holds (in memory) of a shape of the workspace: what is on screen, not on the device. */
export function liveRowCount(
  page: Page,
  workspaceId: string,
  kind: 'teams' | 'members' | 'ownMemberships',
): Promise<number> {
  return page.evaluate(
    async ({ module, workspaceId, kind }) => {
      const { syncRegistry } = await import(/* @vite-ignore */ module);
      return syncRegistry.get({ kind, workspaceId }).size as number;
    },
    { module: '/src/sync/shapes.ts', workspaceId, kind },
  );
}

/** How many rows the page itself holds (in memory) of a team's shape: what a follower tab mirrors from the leader. */
export function liveTeamRowCount(
  page: Page,
  workspaceId: string,
  teamId: string,
  kind: 'issues' | 'workflowStates' | 'teamMembers' = 'issues',
): Promise<number> {
  return page.evaluate(
    async ({ module, workspaceId, teamId, kind }) => {
      const { syncRegistry } = await import(/* @vite-ignore */ module);
      return syncRegistry.get({ kind, workspaceId, teamId }).size as number;
    },
    { module: '/src/sync/shapes.ts', workspaceId, teamId, kind },
  );
}

/** Starts a team shape the way a screen that reads it would (no screen reads the workflow states yet) and waits for it. */
export function openTeamShapeInPage(
  page: Page,
  workspaceId: string,
  teamId: string,
  kind: 'issues' | 'workflowStates' | 'teamMembers',
): Promise<void> {
  return page.evaluate(
    async ({ module, workspaceId, teamId, kind }) => {
      const { syncRegistry } = await import(/* @vite-ignore */ module);
      syncRegistry.hold({ kind, workspaceId, teamId });
      await syncRegistry.get({ kind, workspaceId, teamId }).preload();
    },
    { module: '/src/sync/shapes.ts', workspaceId, teamId, kind },
  );
}

/**
 * How many writes the device holds in the outbox of the workspace, whichever tab queued them (read from IndexedDB, through
 * the page's own copy of the outbox module). A tab's banner counts what the device holds, the other tabs' writes included,
 * so one tab's banner can show up before another tab's own write is stored: it is not a point to wait for before a reload
 * or a second write; poll this count instead.
 */
export function storedWriteCount(page: Page, workspaceId: string): Promise<number> {
  return page.evaluate(
    async ({ module, workspaceId }) => {
      const { outbox } = await import(/* @vite-ignore */ module);
      return (await outbox.storedCount(workspaceId)) as number;
    },
    { module: '/src/sync/outbox.ts', workspaceId },
  );
}

/**
 * The idempotency keys of the writes the device holds in the outbox of the workspace, in the order they were stored
 * (through the page's own copy of the outbox module).
 */
export function storedWriteKeys(page: Page, workspaceId: string): Promise<string[]> {
  return page.evaluate(
    async ({ module, workspaceId }) => {
      const { outbox } = await import(/* @vite-ignore */ module);
      const writes = (await outbox.pendingWrites(workspaceId)) as Array<{ idempotencyKey: string }>;
      return writes.map((write) => write.idempotencyKey);
    },
    { module: '/src/sync/outbox.ts', workspaceId },
  );
}

/**
 * The idempotency keys held by every outbox database of the origin, by database name, in the order they were stored. Read
 * straight from IndexedDB: unlike `storedWriteKeys` it needs no signed-in page (the sign-in screen has no session, so the
 * outbox module cannot name a device there).
 */
export function outboxRecords(page: Page): Promise<Record<string, string[]>> {
  return page.evaluate(async () => {
    const found = (await indexedDB.databases?.()) ?? [];
    const names = found.flatMap((db) => (db.name?.endsWith('-outbox-v1') ? [db.name] : []));
    const records: Record<string, string[]> = {};
    for (const name of names) {
      records[name] = await new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('writes')) {
            db.close();
            resolve([]);
            return;
          }
          const request = db.transaction('writes', 'readonly').objectStore('writes').getAll();
          request.onerror = () => {
            db.close();
            reject(request.error);
          };
          request.onsuccess = () => {
            db.close();
            const rows = request.result as Array<{ id: string; seq: number }>;
            resolve(rows.sort((a, b) => a.seq - b.seq).map((row) => row.id));
          };
        };
      });
    }
    return records;
  });
}
