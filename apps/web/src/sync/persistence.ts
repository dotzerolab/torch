// The device copy of a workspace: one SQLite database per workspace in the browser's private file system (OPFS), read
// back on the next visit so the page renders before the network answers (ADR 0001 section 5). Everything of a
// workspace lives under one name, so signing out or losing a workspace removes it with one prefix match.
//
// The store name carries the person (`identity.ts`) and the schema version: a store written by another version is
// deleted when the page opens the workspace, never migrated (the server is the source of truth, a reload refills it).
// The outbox database of the workspace has the same prefix but its own version, so that reset never reaches it.
import {
  type BrowserWASQLiteDatabase,
  createBrowserWASQLitePersistence,
  openBrowserWASQLiteOPFSDatabase,
  type PersistedCollectionPersistence,
} from '@tanstack/browser-db-sqlite-persistence';
import { bindSession, deviceScope, type SessionIdentity, sessionScopes } from './identity.ts';
import { TEAM_KINDS } from './registry.ts';

/**
 * Bump when the layout of what is stored changes: stores of other versions are deleted on open.
 * 2: the stored issue row carries the estimate, due date, parent, sort order and state timestamps.
 * 3: comments, files and documents are stored kinds (per-issue comments and files, team documents, document bodies).
 * 4: My Issues is a stored collection (one copy of the person's issues across teams); a v3 store has no such copy.
 * 5: the synced member row carries `kind` (person or service account); a v4 store would offer an integrator as a person.
 * 6: the issue row carries its cycle, project and project milestone, the team row its planning switches, and the cycles of a
 *    team are a stored kind; a v5 store holds none of them.
 * 7: the history of an issue carries `client_name` (the connected app behind a change); a v6 store lacks the column, so
 *    its rows would read "via mcp" until they synced again.
 * 8: the team row carries `moving_from` (a team held while it is moved in from another tool); a v7 store lacks the
 *    column, so a held team would offer "new issue" until the row synced again.
 */
export const LOCAL_SCHEMA_VERSION = 8;

/** Names carry no product name: the same origin may host other apps. */
export const storeName = (workspaceId: string, version = LOCAL_SCHEMA_VERSION) =>
  `${deviceScope(workspaceId)}-v${version}`;
/** Every store of this person in the workspace, whatever its schema version (not the outbox: that has its own). */
const storePrefix = (workspaceId: string) => `${deviceScope(workspaceId)}-v`;
/** Everything the device keeps of the workspace, for every person and every version: stores and outbox. */
const workspacePrefix = (workspaceId: string) => `ws-${workspaceId}-`;

/** The part of the OPFS root directory the store needs. */
export type DirectoryLike = {
  keys(): AsyncIterable<string>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
};

/** What the store needs of the browser; tests replace it. */
export type StoragePlatform = {
  root(): Promise<DirectoryLike>;
  indexedDbNames(): Promise<string[]>;
  deleteIndexedDb(name: string): Promise<void>;
  openDatabase(name: string): Promise<BrowserWASQLiteDatabase>;
  /** Prefixes whose removal failed: the next page load removes them before it opens any store. */
  pendingWipes?: { read(): string[]; write(prefixes: string[]): void };
};

const PENDING_WIPES_KEY = 'wipe-pending';

export const browserPlatform: StoragePlatform = {
  root: () => navigator.storage.getDirectory() as unknown as Promise<DirectoryLike>,
  async indexedDbNames() {
    const list = await indexedDB.databases?.();
    return (list ?? []).flatMap((db) => (db.name ? [db.name] : []));
  },
  deleteIndexedDb: (name) =>
    new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      // Another tab still holds it: the deletion completes when that connection closes.
      request.onblocked = () => resolve();
    }),
  openDatabase: (name) => openBrowserWASQLiteOPFSDatabase({ databaseName: name }),
  pendingWipes: {
    read() {
      try {
        const value = JSON.parse(localStorage.getItem(PENDING_WIPES_KEY) ?? '[]') as unknown;
        return Array.isArray(value) ? value.filter((name) => typeof name === 'string') : [];
      } catch {
        return [];
      }
    },
    write(prefixes) {
      try {
        if (prefixes.length === 0) localStorage.removeItem(PENDING_WIPES_KEY);
        else localStorage.setItem(PENDING_WIPES_KEY, JSON.stringify(prefixes));
      } catch {
        // No storage for the marker: the wipe is best effort.
      }
    },
  },
};

export type Store = {
  workspaceId: string;
  name: string;
  persistence: PersistedCollectionPersistence;
  database: BrowserWASQLiteDatabase;
  close(): Promise<void>;
};

const stores = new Map<string, Promise<Store>>();
// The stores that finished opening: a collection factory is synchronous and asks here whether a device copy exists.
const openStores = new Map<string, Store>();
// The collection ids each open store already holds rows for ("warm"), read when the store opened and kept current.
const stored = new Map<string, Set<string>>();

/** Does the device already hold a copy of this collection (so a persisted instance starts from it)? */
export const hasDeviceCopy = (workspaceId: string, collectionId: string) =>
  stored.get(workspaceId)?.has(collectionId) ?? false;

/**
 * The newest restart generation the device holds for a shape, 0 when it holds none: `base` is generation 1, `base~N` is
 * generation N (see `registry.ts`). A leader that starts the shape continues from it.
 */
export function storedGeneration(workspaceId: string, baseId: string): number {
  let latest = 0;
  for (const id of stored.get(workspaceId) ?? []) {
    if (id === baseId) latest = Math.max(latest, 1);
    else if (id.startsWith(`${baseId}~`)) {
      const n = Number(id.slice(baseId.length + 1));
      if (Number.isInteger(n)) latest = Math.max(latest, n);
    }
  }
  return latest;
}

async function readStored(workspaceId: string, database: BrowserWASQLiteDatabase): Promise<void> {
  const rows = await database
    .execute<{ collection_id: string }>('SELECT collection_id FROM collection_registry')
    .catch(() => [] as { collection_id: string }[]);
  stored.set(workspaceId, new Set(rows.map((row) => row.collection_id)));
}

/**
 * Waits until the store holds exactly `rows` rows of the collection. The persisted instance publishes before its rows
 * are on the device, and ending it earlier would cut the write short; a row that was deleted is only stored once the
 * count is down, so more rows than asked for are not enough. `rows` may be a function, read again at every poll: a live
 * shape keeps changing while the store catches up, and a frozen number would never be met. The wait is bounded (the copy
 * queue runs one job at a time and must not stall behind it) and tells whether the store got there.
 */
export async function waitUntilStored(
  workspaceId: string,
  collectionId: string,
  rows: number | (() => number),
  {
    timeoutMs = 60_000,
    pollMs = 200,
    isCancelled = () => false,
  }: { timeoutMs?: number; pollMs?: number; isCancelled?: () => boolean } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !isCancelled()) {
    const store = openStores.get(workspaceId);
    if (!store) return false;
    try {
      const [registered] = await store.database.execute<{ table_name: string }>(
        'SELECT table_name FROM collection_registry WHERE collection_id = ?',
        [collectionId],
      );
      if (registered) {
        const [count] = await store.database.execute<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${quote(registered.table_name)}`,
        );
        if (Number(count?.n ?? 0) === (typeof rows === 'function' ? rows() : rows)) {
          await readStored(workspaceId, store.database);
          return true;
        }
      }
    } catch {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return false;
}

// Background copies of cold shapes (see `collections.ts`): one at a time, and all stopped when the store closes. A pass that
// removes rows the server removed (a refresh) goes ahead of the first copies that wait, so a deleted or revoked row does not
// stay on the device behind a long line of copies. A job names the team it copies for: when the team is lost its waiting jobs
// never start, the one that runs is stopped, and the delete that follows waits for the jobs of that team only.
/**
 * The "team" of a copy job whose shape holds rows of every team of the workspace (My Issues): the loss of any team stops it,
 * and the delete of its copy waits for it.
 */
export const ANY_TEAM = '*';

type CopyEntry = {
  job: (registerStop: (stop: () => void) => void) => Promise<void>;
  /** The team the job copies for; `ANY_TEAM` for My Issues; null for another shape of the workspace; undefined when the caller did not say. */
  team: string | null | undefined;
  priority: 'copy' | 'refresh';
  cancelled: boolean;
  stop?: () => void;
  done: Promise<void>;
  finish: () => void;
};
type CopyLane = { waiting: CopyEntry[]; current: CopyEntry | null };
const copyLanes = new Map<string, CopyLane>();

function pumpCopies(workspaceId: string): void {
  const lane = copyLanes.get(workspaceId);
  if (!lane || lane.current) return;
  const entry = lane.waiting.shift();
  if (!entry) return;
  lane.current = entry;
  void (async () => {
    try {
      if (entry.cancelled || !openStores.has(workspaceId)) return;
      await entry.job((stop) => {
        entry.stop = stop;
      });
    } catch {
      // The copy is an optimisation: the next visit tries again.
    } finally {
      entry.finish();
      if (lane.current === entry) lane.current = null;
      pumpCopies(workspaceId);
    }
  })();
}

/**
 * Runs `job` after the earlier copies of the workspace (refresh passes first). `stop` ends it early (the store is closing, or
 * its team was lost). Resolves when the job ended, failed or was skipped; never rejects.
 */
export function queueDeviceCopy(
  workspaceId: string,
  job: (registerStop: (stop: () => void) => void) => Promise<void>,
  options: { team?: string | null; priority?: 'copy' | 'refresh' } = {},
): Promise<void> {
  const lane = copyLanes.get(workspaceId) ?? { waiting: [], current: null };
  copyLanes.set(workspaceId, lane);
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const entry: CopyEntry = {
    job,
    team: options.team,
    priority: options.priority ?? 'copy',
    cancelled: false,
    done,
    finish,
  };
  if (entry.priority === 'refresh') {
    const firstCopy = lane.waiting.findIndex((waiting) => waiting.priority === 'copy');
    lane.waiting.splice(firstCopy === -1 ? lane.waiting.length : firstCopy, 0, entry);
  } else {
    lane.waiting.push(entry);
  }
  pumpCopies(workspaceId);
  return done;
}

/** Stops the jobs of a lost team (the waiting ones never start); resolves when every job that may touch it has ended. */
function endTeamCopies(workspaceId: string, teamId: string): Promise<void> {
  const lane = copyLanes.get(workspaceId);
  if (!lane) return Promise.resolve();
  const ended: Promise<void>[] = [];
  for (const entry of [...lane.waiting, ...(lane.current ? [lane.current] : [])]) {
    // A job that did not say its team may be this one's: it is waited for, but not cancelled.
    if (entry.team === undefined) {
      ended.push(entry.done);
    } else if (entry.team === teamId || entry.team === ANY_TEAM) {
      entry.cancelled = true;
      entry.stop?.();
      ended.push(entry.done);
    }
  }
  return Promise.all(ended).then(() => {});
}

/** Stops the copy jobs of My Issues; resolves when they have ended. */
function endMyIssuesCopies(workspaceId: string): Promise<void> {
  const lane = copyLanes.get(workspaceId);
  if (!lane) return Promise.resolve();
  const ended: Promise<void>[] = [];
  for (const entry of [...lane.waiting, ...(lane.current ? [lane.current] : [])]) {
    if (entry.team !== ANY_TEAM) continue;
    entry.cancelled = true;
    entry.stop?.();
    ended.push(entry.done);
  }
  return Promise.all(ended).then(() => {});
}

// A first copy is on the device whole or not at all. Before one starts its collection is marked; the mark goes when the copy
// is complete. A copy that was cut short (its instance ended, a write failed, the page went away) is removed with its rows,
// resume position and registry entry, at once or, when the page went away, when the store opens next. Left alone, such a copy
// is read by the next visit as a collection that stopped at its resume position, and the rest of the rows never come.
const PENDING_COPIES = 'copy_pending';

/** The first copy of a collection is about to be written. */
export async function beginDeviceCopy(workspaceId: string, collectionId: string): Promise<void> {
  const open = stores.get(workspaceId);
  if (!open) return;
  const { database } = await open;
  await database.execute(
    `CREATE TABLE IF NOT EXISTS ${PENDING_COPIES} (collection_id TEXT PRIMARY KEY)`,
  );
  await database.execute(`INSERT OR REPLACE INTO ${PENDING_COPIES} VALUES (?)`, [collectionId]);
}

/** The first copy ended: whole, it stays; otherwise nothing of it stays. */
export async function endDeviceCopy(
  workspaceId: string,
  collectionId: string,
  complete: boolean,
): Promise<void> {
  const open = stores.get(workspaceId);
  if (!open) return;
  const { database } = await open;
  if (!complete) await removeCollections(database, collectionId);
  await database
    .execute(`DELETE FROM ${PENDING_COPIES} WHERE collection_id = ?`, [collectionId])
    .catch(() => {});
  await readStored(workspaceId, database);
}

/** Removes the copies a page left half written. */
async function sweepIncompleteCopies(database: BrowserWASQLiteDatabase): Promise<void> {
  let marked: ReadonlyArray<{ collection_id: string }>;
  try {
    marked = await database.execute(`SELECT collection_id FROM ${PENDING_COPIES}`);
  } catch {
    return;
  }
  for (const { collection_id } of marked) {
    await removeCollections(database, collection_id);
    await database.execute(`DELETE FROM ${PENDING_COPIES} WHERE collection_id = ?`, [
      collection_id,
    ]);
  }
}

/** The device copy of a workspace if it is open now, else null (the page then keeps the shape in memory only). */
export function persistenceFor(workspaceId: string): PersistedCollectionPersistence | null {
  return openStores.get(workspaceId)?.persistence ?? null;
}

/** `base`, `base-journal`, `base.lock` ...: every file the database engine keeps for one database. */
const belongsTo = (entry: string, base: string) =>
  entry === base || entry.startsWith(`${base}-`) || entry.startsWith(`${base}.`);

/** Every OPFS entry and IndexedDB database whose name `matches`. */
async function listMatching(
  platform: StoragePlatform,
  matches: (name: string) => boolean,
): Promise<{ files: string[]; databases: string[] }> {
  const root = await platform.root();
  const files: string[] = [];
  for await (const name of root.keys()) if (matches(name)) files.push(name);
  const databases = (await platform.indexedDbNames()).filter(matches);
  return { files, databases };
}

async function removeMatching(
  platform: StoragePlatform,
  matches: (name: string) => boolean,
): Promise<void> {
  const { files, databases } = await listMatching(platform, matches);
  const root = await platform.root();
  for (const name of files) await root.removeEntry(name, { recursive: true }).catch(() => {});
  for (const name of databases) await platform.deleteIndexedDb(name).catch(() => {});
}

/** True when something of the prefix is still on the device (a wipe that did not go through). */
async function anyLeft(platform: StoragePlatform, prefix: string): Promise<boolean> {
  try {
    const { files, databases } = await listMatching(platform, (name) => name.startsWith(prefix));
    return files.length + databases.length > 0;
  } catch {
    return true;
  }
}

/**
 * The session starts: binds the person's workspaces (nothing of the device is named, read or resumed before this), then
 * removes what a wipe left behind and everything of the device that does not belong to this session: the files of
 * another person who signed in here before (a session that ended by expiry leaves them), of a workspace this person no
 * longer belongs to, and of the first version of the names. Never rejects: what cannot be removed stays unreadable,
 * since every name this session uses carries its own member.
 */
export async function startDeviceSession(
  workspaces: readonly SessionIdentity[],
  platform: StoragePlatform = browserPlatform,
): Promise<void> {
  bindSession(workspaces);
  try {
    const pending = platform.pendingWipes?.read() ?? [];
    const stillPending: string[] = [];
    for (const prefix of pending) {
      await removeMatching(platform, (name) => name.startsWith(prefix));
      if (await anyLeft(platform, prefix)) stillPending.push(prefix);
    }
    if (pending.length > 0) platform.pendingWipes?.write(stillPending);
    const scopes = sessionScopes().map((scope) => `${scope}-`);
    await removeMatching(
      platform,
      (name) => name.startsWith('ws-') && !scopes.some((scope) => name.startsWith(scope)),
    );
  } catch {
    // The device may not be readable at all (private mode): the page works from memory.
  }
}

/**
 * Opens (once per page) the store of a workspace. Stores of the same workspace written by another schema version are
 * deleted first. Rejects when the browser cannot keep files (private mode, no OPFS): callers fall back to memory.
 */
export function openWorkspaceStore(
  workspaceId: string,
  platform: StoragePlatform = browserPlatform,
  version = LOCAL_SCHEMA_VERSION,
): Promise<Store> {
  const cached = stores.get(workspaceId);
  if (cached) return cached;
  const name = storeName(workspaceId, version);
  const opened = (async (): Promise<Store> => {
    await removeMatching(
      platform,
      (entry) => entry.startsWith(storePrefix(workspaceId)) && !belongsTo(entry, name),
    );
    const database = await platform.openDatabase(name);
    const persistence = createBrowserWASQLitePersistence({ database });
    const store: Store = {
      workspaceId,
      name,
      persistence,
      database,
      close: async () => {
        await database.close?.();
      },
    };
    openStores.set(workspaceId, store);
    await sweepIncompleteCopies(database).catch(() => {});
    await readStored(workspaceId, database);
    return store;
  })();
  stores.set(workspaceId, opened);
  opened.catch(() => stores.delete(workspaceId));
  return opened;
}

/** Closes the open store of a workspace without deleting it. */
export async function closeWorkspaceStore(workspaceId: string): Promise<void> {
  const open = stores.get(workspaceId);
  stores.delete(workspaceId);
  openStores.delete(workspaceId);
  stored.delete(workspaceId);
  const lane = copyLanes.get(workspaceId);
  copyLanes.delete(workspaceId);
  for (const entry of [...(lane?.waiting ?? []), ...(lane?.current ? [lane.current] : [])]) {
    entry.cancelled = true;
    entry.stop?.();
    // A job that never started has nobody to end it: its promise settles here.
    if (entry !== lane?.current) entry.finish();
  }
  if (open) await open.then((store) => store.close()).catch(() => {});
}

/** Closes every open store (another tab is about to delete the files). */
export async function closeAllStores(): Promise<void> {
  await Promise.all([...stores.keys()].map((workspaceId) => closeWorkspaceStore(workspaceId)));
}

/**
 * Removes everything the device keeps of ONE workspace: its OPFS files and IndexedDB databases (store and outbox), of
 * every schema version and every person. Other workspaces on the same origin are untouched. What could not be removed
 * (a tab still holds the files) is remembered, and the next page load removes it before it opens any store.
 */
export async function wipeWorkspaceStore(
  workspaceId: string,
  platform: StoragePlatform = browserPlatform,
): Promise<void> {
  await closeWorkspaceStore(workspaceId);
  const prefix = workspacePrefix(workspaceId);
  await removeMatching(platform, (name) => name.startsWith(prefix)).catch(() => {});
  if (await anyLeft(platform, prefix)) {
    const pending = platform.pendingWipes?.read() ?? [];
    if (!pending.includes(prefix)) platform.pendingWipes?.write([...pending, prefix]);
  }
}

// What the persistence library keeps per collection besides its two tables (copied from its own cleanup of a retired
// generation; the version is pinned, and the revocation e2e proves the rows are gone from a real store).
const PER_COLLECTION_TABLES = [
  'applied_tx',
  'collection_expected_keys',
  'collection_metadata',
  'persisted_index_registry',
  'leader_term',
  'collection_version',
  'collection_reset_epoch',
] as const;

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/**
 * Removes the persisted rows of every collection whose id matches `like` (an SQL LIKE pattern) except `keepId`.
 * A missing registry means nothing was ever persisted.
 */
async function removeCollections(
  database: BrowserWASQLiteDatabase,
  like: string | readonly string[],
  keepId = '',
): Promise<void> {
  const likes = typeof like === 'string' ? [like] : like;
  if (likes.length === 0) return;
  let registered: ReadonlyArray<{
    collection_id: string;
    table_name: string;
    tombstone_table_name: string;
  }>;
  try {
    registered = await database.execute(
      `SELECT collection_id, table_name, tombstone_table_name FROM collection_registry WHERE (${likes
        .map(() => 'collection_id LIKE ?')
        .join(' OR ')}) AND collection_id != ?`,
      [...likes, keepId],
    );
  } catch {
    return;
  }
  // The rows go first, all of them, then what points at them, and the registry entries last: whatever stops this half way
  // leaves entries without rows, never rows nobody lists.
  for (const row of registered) {
    await database.execute(`DROP TABLE IF EXISTS ${quote(row.table_name)}`);
    await database.execute(`DROP TABLE IF EXISTS ${quote(row.tombstone_table_name)}`);
  }
  for (let at = 0; at < registered.length; at += 100) {
    const ids = registered.slice(at, at + 100).map((row) => row.collection_id);
    const marks = ids.map(() => '?').join(', ');
    for (const table of PER_COLLECTION_TABLES) {
      await database.execute(`DELETE FROM ${table} WHERE collection_id IN (${marks})`, ids);
    }
    await database.execute(
      `DELETE FROM collection_registry WHERE collection_id IN (${marks})`,
      ids,
    );
  }
  await database
    .execute(
      `DELETE FROM cache_generation WHERE (${likes
        .map(() => 'physical_id LIKE ?')
        .join(' OR ')}) AND physical_id != ?`,
      [...likes, keepId],
    )
    .catch(() => {});
}

/**
 * The team is gone for this person: delete the persisted rows of its shapes (issues, workflow states, team members, labels,
 * relations and the other snapshots, the shapes of its issues) while the other teams of the workspace stay. Collection
 * ids are `<kind>-<workspaceId>-<teamId>` (the shapes of one issue add `-<issueId>`) plus a restart suffix; workspace and
 * team ids are fixed-length UUIDs, so a prefix match cannot reach another team.
 */
export async function deleteTeamRows(workspaceId: string, teamId: string): Promise<void> {
  // First of all, before anything is awaited: the copy jobs of the team that wait never start, the one that runs is stopped.
  const jobs = endTeamCopies(workspaceId, teamId);
  const open = stores.get(workspaceId);
  if (!open) return;
  const { database } = await open;
  const remove = async () => {
    await removeCollections(
      database,
      TEAM_KINDS.map((kind) => `${kind}-${workspaceId}-${teamId}%`),
    );
    await readStored(workspaceId, database);
  };
  await remove();
  // A copy job that was running when the team went (its instance is cancelled, but a write in flight lands) can put a
  // collection back after the delete above. Once the jobs of the team have ended, delete once more. The first delete does
  // not wait: the rows of a lost team leave the device at once.
  void jobs.then(remove).catch(() => {});
}

/**
 * The device copy of My Issues: one shape of the workspace that holds rows of every team the person could see, so it
 * cannot be removed with one team's prefix. Every instance of it goes (its ids are `myIssues-<workspaceId>` plus a restart
 * suffix); it is read from the server again the next time the screen opens.
 */
export async function deleteMyIssuesRows(workspaceId: string): Promise<void> {
  // Before anything is awaited, as for a team: a copy of My Issues that waits never starts, the one that runs is stopped.
  const jobs = endMyIssuesCopies(workspaceId);
  const open = stores.get(workspaceId);
  if (!open) return;
  const { database } = await open;
  const remove = async () => {
    await removeCollections(database, `myIssues-${workspaceId}%`);
    await readStored(workspaceId, database);
  };
  await remove();
  // A first copy that a pause kept running can write rows it fetched before the team went; delete once more when it ended.
  void jobs.then(remove).catch(() => {});
}

/** Deletes the persisted shapes of every team whose id is not in `keep`: the device copy of teams that are gone. */
export async function deleteTeamsExcept(workspaceId: string, keep: Set<string>): Promise<void> {
  const open = stores.get(workspaceId);
  if (!open) return;
  const { database } = await open;
  let registered: ReadonlyArray<{ collection_id: string }>;
  try {
    registered = await database.execute('SELECT collection_id FROM collection_registry');
  } catch {
    return;
  }
  const gone = new Set<string>();
  for (const kind of TEAM_KINDS) {
    const prefix = `${kind}-${workspaceId}-`;
    for (const { collection_id } of registered) {
      if (!collection_id.startsWith(prefix)) continue;
      // Workspace and team ids are fixed-length UUIDs; what follows is a restart suffix.
      const teamId = collection_id.slice(prefix.length, prefix.length + 36);
      if (!keep.has(teamId)) gone.add(teamId);
    }
  }
  for (const teamId of gone) await deleteTeamRows(workspaceId, teamId);
  // My Issues holds rows of the teams that are gone too, and no team prefix reaches it.
  if (gone.size > 0) await deleteMyIssuesRows(workspaceId);
}

/**
 * A shape started over (the person's access changed): what its old instances persisted may hold rows the person can
 * no longer see, and the next page load would show them first. Every instance of the shape but `keepId` goes.
 */
export async function deleteShapeRows(
  workspaceId: string,
  baseId: string,
  keepId: string,
): Promise<void> {
  const open = stores.get(workspaceId);
  if (!open) return;
  const { database } = await open;
  await removeCollections(database, `${baseId}%`, keepId);
  await readStored(workspaceId, database);
}

/** Test helper: forget the open stores without touching any file. */
export function resetStoresForTests() {
  stores.clear();
  openStores.clear();
  stored.clear();
  copyLanes.clear();
}
