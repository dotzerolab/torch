import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePlatform } from '../test/device-platform.ts';
import { bindSession, bindTestSession, deviceScope, resetIdentityForTests } from './identity.ts';
import { outboxDatabaseName } from './outbox.ts';
import {
  ANY_TEAM,
  beginDeviceCopy,
  closeWorkspaceStore,
  deleteMyIssuesRows,
  deleteTeamRows,
  deleteTeamsExcept,
  endDeviceCopy,
  hasDeviceCopy,
  LOCAL_SCHEMA_VERSION,
  openWorkspaceStore,
  queueDeviceCopy,
  resetStoresForTests,
  startDeviceSession,
  storedGeneration,
  storeName,
  waitUntilStored,
  wipeWorkspaceStore,
} from './persistence.ts';
import { createRegistry, type ShapeKey, TEAM_KINDS } from './registry.ts';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const TEAM_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ISSUE_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

/** The id the registry gives the device copy of a team shape (for the shapes of one issue, of ISSUE_1). */
function idOf(kind: (typeof TEAM_KINDS)[number], workspaceId: string, teamId: string): string {
  let id = '';
  const remember = (_key: ShapeKey, made: string) => {
    id = made;
    return { cleanup() {} };
  };
  const none = () => ({ cleanup() {} });
  const registry = createRegistry({
    teams: none,
    members: none,
    ownMemberships: none,
    workspaceLabels: none,
    myIssues: none,
    issues: remember,
    workflowStates: remember,
    teamMembers: remember,
    labels: remember,
    issueLabels: remember,
    issueRelations: remember,
    issueLinks: remember,
    issueSubscribers: remember,
    cycles: remember,
    issueDetail: remember,
    issueActivity: remember,
    issueComments: remember,
    issueAttachments: remember,
    documents: remember,
    documentContent: remember,
  });
  registry.get({ kind, workspaceId, teamId, issueId: ISSUE_1 } as ShapeKey);
  return id;
}

beforeEach(() => {
  resetStoresForTests();
  bindTestSession(WS_A, WS_B);
});
afterEach(() => resetIdentityForTests());

describe('persistence', () => {
  it('names the store after the workspace, the signed-in member and the schema version, without a product name', () => {
    expect(storeName(WS_A)).toBe(`ws-${WS_A}-mmemberof-v${LOCAL_SCHEMA_VERSION}`);
  });

  it('keeps every file name short enough for the browser to open it (a longer one failed to open)', () => {
    bindSession([{ id: WS_A, memberId: 'c0a80123-4567-4abc-8def-0123456789ab' }]);
    // The longest name is the store of a two digit schema version: the browser opens up to about 55 characters.
    expect(storeName(WS_A, 99).length).toBeLessThanOrEqual(54);
    expect(storeName(WS_A)).toBe(`ws-${WS_A}-mc0a80123-v${LOCAL_SCHEMA_VERSION}`);
  });

  it('cannot name anything before the session is known', () => {
    resetIdentityForTests();
    expect(() => storeName(WS_A)).toThrow();
  });

  it('version bump resets the store', async () => {
    const { platform, files, indexedDbs } = fakePlatform();
    // A store another version wrote (and a database of the outbox), and another workspace's old store.
    const scope = deviceScope(WS_A);
    for (const name of [`${scope}-v0`, `${scope}-v0-journal`, `${deviceScope(WS_B)}-v0`])
      files.add(name);
    // The outbox has its own version: a new schema of the store never deletes the writes that wait to be sent.
    indexedDbs.add(`${scope}-outbox-v1`);

    const store = await openWorkspaceStore(WS_A, platform);

    expect(store.name).toBe(storeName(WS_A));
    expect([...files].filter((name) => name.startsWith(`${scope}-v0`))).toEqual([]);
    expect([...indexedDbs]).toEqual([`${scope}-outbox-v1`]);
    expect(files.has(`${deviceScope(WS_B)}-v0`)).toBe(true);
    expect(files.has(storeName(WS_A))).toBe(true);
  });

  it('older stores are rebuilt: the synced team row carries its hold now, so the earlier layouts are deleted on open and the current one kept', async () => {
    const { platform, files } = fakePlatform();
    const scope = deviceScope(WS_A);
    files.add(`${scope}-v1`);
    files.add(`${scope}-v1-journal`);
    files.add(`${scope}-v2`);
    files.add(`${scope}-v2-journal`);
    files.add(`${scope}-v3`);
    files.add(`${scope}-v3-journal`);
    files.add(`${scope}-v4`);
    files.add(`${scope}-v4-journal`);
    files.add(`${scope}-v5`);
    files.add(`${scope}-v5-journal`);
    files.add(`${scope}-v7`);
    files.add(`${scope}-v7-journal`);
    // A store of the layout the page writes now (a second tab opened it earlier) stays.
    files.add(`${scope}-v8`);

    const store = await openWorkspaceStore(WS_A, platform);

    expect(LOCAL_SCHEMA_VERSION).toBe(8);
    expect(store.name).toBe(`${scope}-v8`);
    for (const old of [
      'v1',
      'v1-journal',
      'v2',
      'v2-journal',
      'v3',
      'v3-journal',
      'v4',
      'v4-journal',
      'v5',
      'v5-journal',
      'v6',
      'v6-journal',
      'v7',
      'v7-journal',
    ]) {
      expect(files.has(`${scope}-${old}`)).toBe(false);
    }
    expect(files.has(`${scope}-v8`)).toBe(true);
  });

  it('a device copy of version 7 is reset once, and what is stored after that stays', async () => {
    const { platform, files } = fakePlatform();
    const scope = deviceScope(WS_A);
    // The device copy of the version before the team's hold, with a collection on it.
    const old = await openWorkspaceStore(WS_A, platform, 7);
    await old.database.execute('CREATE TABLE collection_registry (collection_id TEXT)');
    await old.database.execute("INSERT INTO collection_registry VALUES ('issues-old')");
    await closeWorkspaceStore(WS_A);
    expect(files.has(`${scope}-v7`)).toBe(true);
    resetStoresForTests();

    // The page of the new version opens it: the old copy is gone, the new one is empty, so every shape reads cold and the
    // signed-in rows come back from the server.
    const fresh = await openWorkspaceStore(WS_A, platform);
    expect(fresh.name).toBe(`${scope}-v8`);
    expect(files.has(`${scope}-v7`)).toBe(false);
    expect(files.has(`${scope}-v7-journal`)).toBe(false);
    expect(hasDeviceCopy(WS_A, 'issues-old')).toBe(false);
    expect(await fresh.database.execute('SELECT name FROM sqlite_master')).toEqual([]);

    // What the new version writes is kept by the visits after it: the reset happens once.
    await fresh.database.execute('CREATE TABLE collection_registry (collection_id TEXT)');
    await fresh.database.execute("INSERT INTO collection_registry VALUES ('issues-new')");
    await closeWorkspaceStore(WS_A);
    resetStoresForTests();
    const again = await openWorkspaceStore(WS_A, platform);
    expect(await again.database.execute('SELECT collection_id FROM collection_registry')).toEqual([
      { collection_id: 'issues-new' },
    ]);
    expect(hasDeviceCopy(WS_A, 'issues-new')).toBe(true);
  });

  it('does not take a version that merely starts with the current one for the current store', async () => {
    const { platform, files } = fakePlatform();
    files.add(`${deviceScope(WS_A)}-v10`);
    await openWorkspaceStore(WS_A, platform);
    expect(files.has(`${deviceScope(WS_A)}-v10`)).toBe(false);
  });

  it('wipe is per workspace', async () => {
    const { platform, files, indexedDbs, databases } = fakePlatform();
    const a = await openWorkspaceStore(WS_A, platform);
    const b = await openWorkspaceStore(WS_B, platform);
    await a.database.execute('CREATE TABLE rows (id TEXT)');
    await a.database.execute("INSERT INTO rows VALUES ('a-row')");
    await b.database.execute('CREATE TABLE rows (id TEXT)');
    await b.database.execute("INSERT INTO rows VALUES ('b-row')");
    indexedDbs.add(`${deviceScope(WS_A)}-outbox-v1`);
    indexedDbs.add(`${deviceScope(WS_B)}-outbox-v1`);

    await wipeWorkspaceStore(WS_A, platform);

    expect([...files].filter((name) => name.includes(WS_A))).toEqual([]);
    expect([...indexedDbs]).toEqual([`${deviceScope(WS_B)}-outbox-v1`]);
    expect(databases.has(storeName(WS_A))).toBe(false);
    expect(await b.database.execute('SELECT id FROM rows')).toEqual([{ id: 'b-row' }]);
    // A later open of A starts from nothing.
    const again = await openWorkspaceStore(WS_A, platform);
    await expect(again.database.execute('SELECT id FROM rows')).rejects.toThrow();
  });

  /** The registry and per-collection tables as the persistence library lays them out, with one collection per team kind. */
  async function seedTeamStores(database: {
    execute: (sql: string, params?: ReadonlyArray<unknown>) => Promise<unknown>;
  }) {
    await database.execute(
      'CREATE TABLE collection_registry (collection_id TEXT PRIMARY KEY, table_name TEXT, tombstone_table_name TEXT)',
    );
    for (const table of [
      'applied_tx',
      'collection_expected_keys',
      'collection_metadata',
      'persisted_index_registry',
      'leader_term',
      'collection_version',
      'collection_reset_epoch',
    ]) {
      await database.execute(`CREATE TABLE ${table} (collection_id TEXT)`);
    }
    await database.execute('CREATE TABLE cache_generation (physical_id TEXT)');
    const add = async (id: string, table: string) => {
      await database.execute(`CREATE TABLE c_${table} (id TEXT)`);
      await database.execute(`CREATE TABLE t_${table} (id TEXT)`);
      await database.execute(`INSERT INTO c_${table} VALUES ('row')`);
      await database.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [
        id,
        `c_${table}`,
        `t_${table}`,
      ]);
      await database.execute('INSERT INTO collection_version VALUES (?)', [id]);
      await database.execute('INSERT INTO cache_generation VALUES (?)', [id]);
    };
    for (const [n, team] of [TEAM_1, TEAM_2].entries()) {
      // The ids the app really gives its collections: made by the registry, not typed here.
      for (const kind of TEAM_KINDS) await add(idOf(kind, WS_A, team), `${kind}${n}`);
    }
    // A restarted shape of team 1 has a suffixed id and its own table.
    await database.execute('CREATE TABLE c_restarted (id TEXT)');
    await database.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [
      `issues-${WS_A}-${TEAM_1}~2`,
      'c_restarted',
      't_restarted',
    ]);
    // The labels of no team belong to the workspace, not to a team.
    await add(`workspaceLabels-${WS_A}`, 'workspaceLabels');
  }

  const tablesOf = async (database: { execute: <T>(sql: string) => Promise<ReadonlyArray<T>> }) =>
    (
      await database.execute<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
    ).map((row) => row.name);

  it('names the shapes of one issue after the team and the issue, so the team prefix reaches them', () => {
    expect(idOf('issueDetail', WS_A, TEAM_1)).toBe(`issueDetail-${WS_A}-${TEAM_1}-${ISSUE_1}`);
    expect(idOf('issueActivity', WS_A, TEAM_1)).toBe(`issueActivity-${WS_A}-${TEAM_1}-${ISSUE_1}`);
    expect(idOf('labels', WS_A, TEAM_1)).toBe(`labels-${WS_A}-${TEAM_1}`);
    expect(idOf('issueComments', WS_A, TEAM_1)).toBe(`issueComments-${WS_A}-${TEAM_1}-${ISSUE_1}`);
    expect(idOf('issueAttachments', WS_A, TEAM_1)).toBe(
      `issueAttachments-${WS_A}-${TEAM_1}-${ISSUE_1}`,
    );
  });

  it("dropTeam deletes the team's persisted rows", async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);

    await deleteTeamRows(WS_A, TEAM_1);

    const left = await database.execute<{ collection_id: string }>(
      'SELECT collection_id FROM collection_registry ORDER BY collection_id',
    );
    // The other team keeps one collection per kind, and the workspace keeps its labels.
    expect(left.filter((row) => row.collection_id.includes(TEAM_1))).toEqual([]);
    expect(left.filter((row) => row.collection_id.includes(TEAM_2))).toHaveLength(
      TEAM_KINDS.length,
    );
    expect(left.map((row) => row.collection_id)).toContain(`workspaceLabels-${WS_A}`);
    const kept = TEAM_KINDS.length + 1;
    expect(left).toHaveLength(kept);
    expect(await database.execute('SELECT * FROM collection_version')).toHaveLength(kept);
    expect(await database.execute('SELECT * FROM cache_generation')).toHaveLength(kept);
    const tables = await tablesOf(database);
    expect(tables).not.toContain('c_restarted');
    // Every shape of the lost team is gone, not only its issues: the live ones, the snapshots and the per-issue ones.
    for (const kind of TEAM_KINDS) {
      expect(tables).not.toContain(`c_${kind}0`);
      expect(tables).toContain(`c_${kind}1`);
    }
    expect(tables).toContain('c_workspaceLabels');
  });

  it('deleteTeamRows deletes again once the copy jobs have ended, for a copy that landed after the first delete', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A copy of a shape of the lost team that was running when the team went: it lands after the first delete.
    const job = queueDeviceCopy(WS_A, async () => {
      await gate;
      await database.execute('CREATE TABLE c_late (id TEXT)');
      await database.execute('CREATE TABLE t_late (id TEXT)');
      await database.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [
        `labels-${WS_A}-${TEAM_1}~2`,
        'c_late',
        't_late',
      ]);
    });
    // The first delete does not wait for the queue: the rows of a lost team leave the device at once.
    await deleteTeamRows(WS_A, TEAM_1);
    release();
    await job;
    await vi.waitFor(async () => {
      const left = await database.execute<{ collection_id: string }>(
        'SELECT collection_id FROM collection_registry',
      );
      expect(left.filter((row) => row.collection_id.includes(TEAM_1))).toEqual([]);
    });
  });

  /** A promise and the function that settles it: a job that holds the queue until the test lets it go. */
  const gate = () => {
    let open: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { closed, open };
  };

  it('deleteTeamRows waits only for the copy jobs of its own team before it deletes again', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);
    const other = gate();
    const late = gate();
    // A job of the lost team lands after the first delete, and a long job of another team waits behind it.
    const lateJob = queueDeviceCopy(
      WS_A,
      async () => {
        await late.closed;
        await database.execute('CREATE TABLE c_late (id TEXT)');
        await database.execute('CREATE TABLE t_late (id TEXT)');
        await database.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [
          `labels-${WS_A}-${TEAM_1}~2`,
          'c_late',
          't_late',
        ]);
      },
      { team: TEAM_1 },
    );
    const otherJob = queueDeviceCopy(WS_A, () => other.closed, { team: TEAM_2 });
    await deleteTeamRows(WS_A, TEAM_1);
    late.open();
    await lateJob;
    // The long job of the other team is still running: what landed must go without waiting for it.
    await vi.waitFor(async () => {
      const left = await database.execute<{ collection_id: string }>(
        'SELECT collection_id FROM collection_registry',
      );
      expect(left.filter((row) => row.collection_id.includes(TEAM_1))).toEqual([]);
    });
    other.open();
    await otherJob;
  });

  it('a copy job of a team that was lost while it waited never starts', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);
    const holder = gate();
    const held = queueDeviceCopy(WS_A, () => holder.closed, { team: TEAM_2 });
    const started = vi.fn();
    const queued = queueDeviceCopy(
      WS_A,
      async () => {
        started();
      },
      { team: TEAM_1 },
    );
    await deleteTeamRows(WS_A, TEAM_1);
    holder.open();
    await held;
    await queued;
    expect(started).not.toHaveBeenCalled();
    // A job of the other team still runs.
    const other = vi.fn();
    await queueDeviceCopy(WS_A, async () => other(), { team: TEAM_2 });
    expect(other).toHaveBeenCalledOnce();
  });

  describe('the copy jobs of My Issues, a shape of the workspace that holds rows of every team', () => {
    it('deleteMyIssuesRows deletes again once the copy job has ended, for a copy that landed after the first delete', async () => {
      const { platform } = fakePlatform();
      const { database } = await openWorkspaceStore(WS_A, platform);
      await seedTeamStores(database);
      const holder = gate();
      // A first copy that a pause kept running: it writes rows it fetched before the team went.
      const job = queueDeviceCopy(
        WS_A,
        async () => {
          await holder.closed;
          await database.execute('CREATE TABLE c_mine_late (id TEXT)');
          await database.execute('CREATE TABLE t_mine_late (id TEXT)');
          await database.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [
            `myIssues-${WS_A}`,
            'c_mine_late',
            't_mine_late',
          ]);
        },
        { team: ANY_TEAM },
      );
      await deleteMyIssuesRows(WS_A);
      holder.open();
      await job;
      await vi.waitFor(async () => {
        const left = await database.execute<{ collection_id: string }>(
          'SELECT collection_id FROM collection_registry',
        );
        expect(left.filter((row) => row.collection_id.startsWith('myIssues-'))).toEqual([]);
      });
    });

    it('the loss of any team stops the running My Issues copy and keeps the waiting one from starting', async () => {
      const { platform } = fakePlatform();
      const { database } = await openWorkspaceStore(WS_A, platform);
      await seedTeamStores(database);
      const holder = gate();
      const stopped = vi.fn();
      const running = queueDeviceCopy(
        WS_A,
        async (registerStop) => {
          registerStop(() => {
            stopped();
            holder.open();
          });
          await holder.closed;
        },
        { team: ANY_TEAM },
      );
      const started = vi.fn();
      const waiting = queueDeviceCopy(
        WS_A,
        async () => {
          started();
        },
        { team: ANY_TEAM },
      );
      await deleteTeamRows(WS_A, TEAM_1);
      await running;
      await waiting;
      expect(stopped).toHaveBeenCalledOnce();
      expect(started).not.toHaveBeenCalled();
    });
  });

  it('a refresh pass goes ahead of the first copies that wait, so a removed row leaves the device soon', async () => {
    const { platform } = fakePlatform();
    await openWorkspaceStore(WS_A, platform);
    const holder = gate();
    const order: string[] = [];
    const held = queueDeviceCopy(WS_A, () => holder.closed);
    const jobs = [
      queueDeviceCopy(WS_A, async () => void order.push('copy 1')),
      queueDeviceCopy(WS_A, async () => void order.push('copy 2')),
      queueDeviceCopy(WS_A, async () => void order.push('refresh 1'), { priority: 'refresh' }),
      queueDeviceCopy(WS_A, async () => void order.push('refresh 2'), { priority: 'refresh' }),
    ];
    holder.open();
    await held;
    await Promise.all(jobs);
    expect(order).toEqual(['refresh 1', 'refresh 2', 'copy 1', 'copy 2']);
  });

  describe('a first copy is on the device whole or not at all', () => {
    const tablesOf = async (database: { execute: <T>(sql: string) => Promise<ReadonlyArray<T>> }) =>
      (
        await database.execute<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )
      ).map((row) => row.name);
    const registered = async (database: {
      execute: <T>(sql: string) => Promise<ReadonlyArray<T>>;
    }) =>
      (
        await database.execute<{ collection_id: string }>(
          'SELECT collection_id FROM collection_registry',
        )
      ).map((row) => row.collection_id);

    it('a copy that ended whole stays and is no longer marked', async () => {
      const { platform } = fakePlatform();
      const { database } = await openWorkspaceStore(WS_A, platform);
      await seedTeamStores(database);
      const id = idOf('labels', WS_A, TEAM_1);
      await beginDeviceCopy(WS_A, id);
      await endDeviceCopy(WS_A, id, true);
      expect(await registered(database)).toContain(id);
      // Opened again, nothing is swept.
      resetStoresForTests();
      const again = await openWorkspaceStore(WS_A, platform);
      expect(await registered(again.database)).toContain(id);
    });

    it('a copy that did not end whole is removed at once: rows, resume position and registry entry', async () => {
      const { platform } = fakePlatform();
      const { database } = await openWorkspaceStore(WS_A, platform);
      await seedTeamStores(database);
      const id = idOf('labels', WS_A, TEAM_1);
      await beginDeviceCopy(WS_A, id);
      await endDeviceCopy(WS_A, id, false);
      expect(await registered(database)).not.toContain(id);
      expect(await registered(database)).toContain(idOf('labels', WS_A, TEAM_2));
      expect(await tablesOf(database)).not.toContain('c_labels0');
      expect(await tablesOf(database)).toContain('c_labels1');
      const marks = await database.execute('SELECT * FROM copy_pending');
      expect(marks).toEqual([]);
    });

    it('a copy cut short by the page is removed when the store opens again', async () => {
      const { platform } = fakePlatform();
      const { database } = await openWorkspaceStore(WS_A, platform);
      await seedTeamStores(database);
      const id = idOf('workflowStates', WS_A, TEAM_1);
      // The page went away between the two calls: the mark is the only thing that remembers the copy was not done.
      await beginDeviceCopy(WS_A, id);
      resetStoresForTests();
      const again = await openWorkspaceStore(WS_A, platform);
      expect(await registered(again.database)).not.toContain(id);
      expect(await registered(again.database)).toContain(idOf('workflowStates', WS_A, TEAM_2));
      expect(await tablesOf(again.database)).not.toContain('c_workflowStates0');
      expect(
        await again.database.execute('SELECT * FROM collection_version WHERE collection_id = ?', [
          id,
        ]),
      ).toEqual([]);
    });
  });

  it('deleteTeamRows removes snapshot kinds', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);

    await deleteTeamRows(WS_A, TEAM_2);

    const tables = await tablesOf(database);
    for (const kind of [
      'labels',
      'issueLabels',
      'issueRelations',
      'issueLinks',
      'issueSubscribers',
      'workflowStates',
      'issueDetail',
      'issueActivity',
      'issueComments',
      'issueAttachments',
      'documents',
      'documentContent',
    ] as const) {
      expect(TEAM_KINDS).toContain(kind);
      expect(tables).not.toContain(`c_${kind}1`);
      expect(tables).toContain(`c_${kind}0`);
    }
  });

  it('deleteTeamsExcept removes the snapshots of a team that is not kept, and nothing of the workspace', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);

    await deleteTeamsExcept(WS_A, new Set([TEAM_2]));

    const tables = await tablesOf(database);
    for (const kind of TEAM_KINDS) {
      expect(tables).not.toContain(`c_${kind}0`);
      expect(tables).toContain(`c_${kind}1`);
    }
    expect(tables).toContain('c_workspaceLabels');
  });

  /** The device copy of My Issues, which holds rows of every team: one collection of the workspace, and a restart suffix. */
  async function seedMyIssues(database: {
    execute: (sql: string, params?: ReadonlyArray<unknown>) => Promise<unknown>;
  }) {
    for (const [id, table] of [
      [`myIssues-${WS_A}`, 'myIssues'],
      [`myIssues-${WS_A}~2`, 'myIssuesTwo'],
    ] as const) {
      await database.execute(`CREATE TABLE c_${table} (id TEXT)`);
      await database.execute(`CREATE TABLE t_${table} (id TEXT)`);
      await database.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [
        id,
        `c_${table}`,
        `t_${table}`,
      ]);
    }
  }

  it('deleteMyIssuesRows removes every instance of the My Issues copy, and nothing else', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);
    await seedMyIssues(database);
    const count = async () =>
      (await database.execute('SELECT collection_id FROM collection_registry')).length;
    const before = await count();

    await deleteMyIssuesRows(WS_A);

    const left = (
      await database.execute<{ collection_id: string }>(
        'SELECT collection_id FROM collection_registry',
      )
    ).map((row) => row.collection_id);
    expect(left.filter((id) => id.startsWith('myIssues-'))).toEqual([]);
    expect(await count()).toBe(before - 2);
    expect(left).toContain(`workspaceLabels-${WS_A}`);
    const tables = await tablesOf(database);
    expect(tables).not.toContain('c_myIssues');
    expect(tables).not.toContain('c_myIssuesTwo');
  });

  it('deleteTeamsExcept also drops the My Issues copy when a team is gone: it holds rows of that team', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);
    await seedMyIssues(database);

    await deleteTeamsExcept(WS_A, new Set([TEAM_2]));

    const left = (
      await database.execute<{ collection_id: string }>(
        'SELECT collection_id FROM collection_registry',
      )
    ).map((row) => row.collection_id);
    expect(left.filter((id) => id.startsWith('myIssues-'))).toEqual([]);
  });

  it('deleteTeamsExcept keeps the My Issues copy while every team of the device is still kept', async () => {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await seedTeamStores(database);
    await seedMyIssues(database);

    await deleteTeamsExcept(WS_A, new Set([TEAM_1, TEAM_2]));

    const left = (
      await database.execute<{ collection_id: string }>(
        'SELECT collection_id FROM collection_registry',
      )
    ).map((row) => row.collection_id);
    expect(left.filter((id) => id.startsWith('myIssues-'))).toHaveLength(2);
  });

  it('does nothing for a workspace whose store is not open', async () => {
    await expect(deleteTeamRows(WS_A, TEAM_1)).resolves.toBeUndefined();
  });
});

describe('session start', () => {
  const MEMBER_A = '2c6bccd5-9fdc-4eb7-8d50-f2e19358a8b9';
  const OLD = '33333333-3333-4333-8333-333333333333';

  it('removes what another person left, a workspace the person left, and the first names; keeps its own', async () => {
    const { platform, files, indexedDbs } = fakePlatform();
    bindSession([{ id: WS_A, memberId: MEMBER_A }]);
    const mine = deviceScope(WS_A);
    for (const name of [
      `${mine}-v1`,
      `${mine}-v1-journal`,
      // Another person's copy of the same workspace (the previous session ended by expiry).
      `ws-${WS_A}-mother-member-v1`,
      // A workspace this session no longer lists.
      `ws-${OLD}-m${MEMBER_A}-v1`,
      // The names before the member was part of them.
      `ws-${WS_A}-v1`,
    ])
      files.add(name);
    indexedDbs.add(`${mine}-outbox-v1`);
    indexedDbs.add(`ws-${WS_A}-mother-member-outbox-v1`);
    indexedDbs.add(`ws-${WS_A}-v1-outbox`);
    files.add('unrelated-app-file');

    await startDeviceSession([{ id: WS_A, memberId: MEMBER_A }], platform);

    expect([...files].sort()).toEqual(['unrelated-app-file', `${mine}-v1`, `${mine}-v1-journal`]);
    expect([...indexedDbs]).toEqual([`${mine}-outbox-v1`]);
  });

  it("a queue held for a sign-in is the first person's: another person who signs in here neither reads nor keeps it", async () => {
    const { platform, indexedDbs } = fakePlatform();
    const FIRST = MEMBER_A;
    const SECOND = '4d4d4d4d-1111-4222-8333-444444444444';
    // The first person's session ended with writes waiting: their outbox database is what the device keeps.
    bindSession([{ id: WS_A, memberId: FIRST }]);
    const firstQueue = outboxDatabaseName(WS_A);
    indexedDbs.add(firstQueue);

    // Another person signs in on the same browser: their queue has another name, and the first one is removed.
    await startDeviceSession([{ id: WS_A, memberId: SECOND }], platform);
    const secondQueue = outboxDatabaseName(WS_A);

    expect(secondQueue).not.toBe(firstQueue);
    expect(indexedDbs.has(firstQueue)).toBe(false);
  });

  it('names nothing before it has bound the session', async () => {
    resetIdentityForTests();
    const { platform } = fakePlatform();
    await startDeviceSession([{ id: WS_A, memberId: MEMBER_A }], platform);
    expect(storeName(WS_A)).toContain('-m2c6bccd5-');
  });

  it('a wipe that left files behind is finished by the next session start, before any store opens', async () => {
    const { platform, files, stuck, pending } = fakePlatform();
    const a = await openWorkspaceStore(WS_A, platform);
    stuck.add(a.name);

    await wipeWorkspaceStore(WS_A, platform);
    expect(files.has(a.name)).toBe(true);
    expect(pending()).toEqual([`ws-${WS_A}-`]);

    // The other tab let go; the person signs in again as the same member.
    stuck.clear();
    await startDeviceSession([{ id: WS_A, memberId: MEMBER_A }], platform);
    expect(files.has(a.name)).toBe(false);
    expect(pending()).toEqual([]);
  });
});

describe('storedGeneration', () => {
  it('is the newest restart generation the device holds for a shape, 0 when it holds none', async () => {
    const { platform } = fakePlatform();
    // The device already holds these copies when the store opens (a leader that takes over continues from them).
    const earlier = await platform.openDatabase(storeName(WS_A));
    await earlier.execute(
      'CREATE TABLE collection_registry (collection_id TEXT PRIMARY KEY, table_name TEXT, tombstone_table_name TEXT)',
    );
    const base = `issues-${WS_A}-${TEAM_1}`;
    for (const id of [
      base,
      `${base}~2`,
      `${base}~11`,
      `${base}~junk`,
      `issues-${WS_A}-${TEAM_2}~7`,
    ])
      await earlier.execute('INSERT INTO collection_registry VALUES (?, ?, ?)', [id, 't', 'u']);
    await openWorkspaceStore(WS_A, platform);

    expect(storedGeneration(WS_A, base)).toBe(11);
    expect(storedGeneration(WS_A, `issues-${WS_A}-${TEAM_2}`)).toBe(7);
    expect(storedGeneration(WS_A, `issues-${WS_A}-cccccccc-cccc-4ccc-8ccc-cccccccccccc`)).toBe(0);
  });
});

describe('waitUntilStored', () => {
  /** A store holding `rows` rows of the collection `c1`, laid out as the persistence library does. */
  async function storeWith(rows: number) {
    const { platform } = fakePlatform();
    const { database } = await openWorkspaceStore(WS_A, platform);
    await database.execute(
      'CREATE TABLE collection_registry (collection_id TEXT PRIMARY KEY, table_name TEXT, tombstone_table_name TEXT)',
    );
    await database.execute('CREATE TABLE c_one (id TEXT)');
    await database.execute("INSERT INTO collection_registry VALUES ('c1', 'c_one', 't_one')");
    const add = async (n: number) => {
      for (let i = 0; i < n; i++) await database.execute('INSERT INTO c_one VALUES (?)', [`r${i}`]);
    };
    const remove = (id: string) => database.execute('DELETE FROM c_one WHERE id = ?', [id]);
    await add(rows);
    return { database, add, remove };
  }
  const fast = { pollMs: 10, timeoutMs: 400 };

  it('is done when the store holds exactly the rows asked for', async () => {
    await storeWith(3);
    expect(await waitUntilStored(WS_A, 'c1', 3, fast)).toBe(true);
  });

  it('does not take MORE rows than asked for as stored: a delete is only stored once the count is down', async () => {
    const { remove } = await storeWith(3);
    const waiting = waitUntilStored(WS_A, 'c1', 2, fast);
    setTimeout(() => void remove('r0'), 100);
    expect(await waiting).toBe(true);
    // A store that never gets there ends the wait at the timeout instead of passing.
    expect(await waitUntilStored(WS_A, 'c1', 1, { pollMs: 10, timeoutMs: 120 })).toBe(false);
  });

  it('re-reads the target while it waits, so a set that keeps changing does not stall it', async () => {
    const { add } = await storeWith(2);
    // The live set had 2 rows when the wait began; a row arrived since and the store follows it.
    let target = 2;
    setTimeout(() => {
      target = 3;
      void add(1).then(() => {});
    }, 50);
    // Before the fix of the target the count (3 after the add) would never equal the frozen 2.
    expect(await waitUntilStored(WS_A, 'c1', () => target, { pollMs: 10, timeoutMs: 1000 })).toBe(
      true,
    );
  });

  it('gives up at the timeout, and the copy queue goes on with the next job', async () => {
    await storeWith(2);
    const order: string[] = [];
    const first = queueDeviceCopy(WS_A, async () => {
      // 5 rows are never stored: this wait is the stall the queue must survive.
      const stored = await waitUntilStored(WS_A, 'c1', 5, { pollMs: 10, timeoutMs: 150 });
      order.push(`first:${stored}`);
    });
    const second = queueDeviceCopy(WS_A, async () => {
      order.push('second');
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['first:false', 'second']);
  });

  it('settles the promise of a job that throws', async () => {
    await storeWith(0);
    const done = queueDeviceCopy(WS_A, async () => {
      throw new Error('copy failed');
    });
    await expect(done).resolves.toBeUndefined();
  });
});
