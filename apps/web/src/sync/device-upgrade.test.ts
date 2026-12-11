// @vitest-environment jsdom
// A device that still runs the schema before the planning columns. The server then answers its issue shape with a
// `must-refetch` (Electric ends every shape of a table that gains a column) and a new snapshot whose rows carry the three
// planning columns. The stored copy must follow without error: the rows that left the shape go, the new rows come in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePlatform } from '../test/device-platform.ts';
import { createIssuesCollection, type SyncedIssue } from './collections.ts';
import { bindTestSession, resetIdentityForTests } from './identity.ts';
import {
  closeWorkspaceStore,
  hasDeviceCopy,
  openWorkspaceStore,
  resetStoresForTests,
  type Store,
} from './persistence.ts';
import type { ShapeContext } from './registry.ts';

const WS = '11111111-1111-4111-8111-111111111111';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEPT = 'cccccccc-cccc-4ccc-8ccc-cccccccccc01';
const GONE = 'cccccccc-cccc-4ccc-8ccc-cccccccccc02';
const NEW = 'cccccccc-cccc-4ccc-8ccc-cccccccccc03';
const COLLECTION = `issues-${WS}-${TEAM}`;
/** The schema the device store was written with, before the planning columns. */
const OLD_SCHEMA = 5;

const context = (): ShapeContext => ({
  dropTeam: vi.fn(),
  inert: false,
  settled: vi.fn(),
  paused: () => false,
  role: 'leader',
});

/** An issue as the shape delivered it before the planning columns. */
const before = (id: string, number: number, title: string) => ({
  id,
  workspace_id: WS,
  team_id: TEAM,
  number,
  title,
  state_id: 's1',
  priority: 0,
  assignee_id: null,
  creator_id: 'm1',
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
  archived_at: null,
  estimate: null,
  due_date: null,
  parent_id: null,
  sort_order: number,
  started_at: null,
  completed_at: null,
  canceled_at: null,
});
/** The same issue as the shape delivers it now. */
const now = (id: string, number: number, title: string) => ({
  ...before(id, number, title),
  cycle_id: null,
  project_id: 'p1',
  project_milestone_id: null,
});

function answer(rows: ReadonlyArray<Record<string, unknown>>, handle: string) {
  const messages = [
    ...rows.map((value, index) => ({
      key: `"public"."issue"/"${String(value.id)}"/${index}`,
      value,
      headers: { operation: 'insert' },
    })),
    { headers: { control: 'up-to-date' } },
  ];
  return new Response(JSON.stringify(messages), {
    status: 200,
    headers: {
      'electric-handle': handle,
      'electric-offset': '1_0',
      'electric-schema': '{}',
      'electric-up-to-date': '',
      'content-type': 'application/json',
    },
  });
}

/** What Electric answers to a client that holds the handle of a shape it has ended. */
const mustRefetch = (handle: string) =>
  new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }]), {
    status: 409,
    headers: { 'electric-handle': handle, 'content-type': 'application/json' },
  });

/** Answers by what the request carries; a request that waits for changes is left hanging. */
function serve(respond: (url: URL) => Response | null) {
  const urls: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      urls.push(url);
      return respond(url) ?? new Promise<Response>(() => {});
    }),
  );
  return urls;
}

const opened: { cleanup(): Promise<void> | void }[] = [];

/** The titles the device store holds for the collection (empty while the store has nothing yet). */
async function storedTitles(store: Store): Promise<string[]> {
  try {
    const [registered] = await store.database.execute<{ table_name: string }>(
      'SELECT table_name FROM collection_registry WHERE collection_id = ?',
      [COLLECTION],
    );
    if (!registered) return [];
    const rows = await store.database.execute<{ value: string }>(
      `SELECT value FROM "${registered.table_name}"`,
    );
    return rows.map((row) => (JSON.parse(row.value) as { title: string }).title).sort();
  } catch {
    return [];
  }
}

/** Waits until the device store holds exactly these titles. */
async function expectStored(store: Store, titles: string[]): Promise<void> {
  await vi.waitFor(async () => expect(await storedTitles(store)).toEqual(titles), {
    timeout: 4_000,
    interval: 25,
  });
}

describe('a device copy written before the planning columns', () => {
  beforeEach(() => {
    resetStoresForTests();
    bindTestSession(WS);
  });
  afterEach(async () => {
    for (const collection of opened.splice(0)) await collection.cleanup();
    vi.unstubAllGlobals();
    resetIdentityForTests();
  });

  it('refetches after a must-refetch and the stored copy follows: gone rows leave, new rows carry the planning columns', async () => {
    const device = fakePlatform();

    // First visit of the old client: the shape holds two issues, and the device copy is written in the background.
    serve((url) =>
      url.searchParams.get('offset') === '-1'
        ? answer([before(KEPT, 1, 'Kept'), before(GONE, 2, 'Gone')], 'h1')
        : null,
    );
    const oldStore = await openWorkspaceStore(WS, device.platform, OLD_SCHEMA);
    const first = createIssuesCollection(WS, TEAM, COLLECTION, context());
    opened.push(first);
    await first.preload();
    expect(first.size).toBe(2);
    await expectStored(oldStore, ['Gone', 'Kept']);
    // The first copy is whole once the device lists the collection: only then does the next visit start from it.
    await vi.waitFor(() => expect(hasDeviceCopy(WS, COLLECTION)).toBe(true), {
      timeout: 4_000,
      interval: 25,
    });
    await first.cleanup();
    opened.length = 0;
    await closeWorkspaceStore(WS);

    // The next visit, after the migration: the device is warm, the server ends the old handle and sends the new snapshot.
    resetStoresForTests();
    const store = await openWorkspaceStore(WS, device.platform, OLD_SCHEMA);
    expect(hasDeviceCopy(WS, COLLECTION)).toBe(true);
    const urls = serve((url) => {
      // A client that starts again asks from nothing, with the handle it was given.
      if (url.searchParams.get('offset') === '-1') {
        return answer([now(KEPT, 1, 'Kept'), now(NEW, 3, 'New')], 'h2');
      }
      return url.searchParams.get('handle') === 'h1' ? mustRefetch('h2') : null;
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warm = createIssuesCollection(WS, TEAM, COLLECTION, context());
    opened.push(warm);
    await warm.preload();

    // The shape asked again from nothing (the new handle comes with the answer) ...
    expect(urls.some((url) => url.searchParams.get('handle') === 'h1')).toBe(true);
    expect(urls.some((url) => url.searchParams.get('offset') === '-1')).toBe(true);
    // ... the collection ends up holding exactly the new snapshot (the device rows show first, then the answer replaces them) ...
    await vi.waitFor(() => expect([...warm.keys()].sort()).toEqual([KEPT, NEW].sort()), {
      timeout: 3_000,
      interval: 25,
    });
    const row: SyncedIssue | undefined = warm.get(NEW);
    expect(row?.project_id).toBe('p1');
    expect(row?.cycle_id).toBeNull();
    expect(row?.project_milestone_id).toBeNull();
    // ... and the device copy holds the same, with the gone issue removed.
    await expectStored(store, ['Kept', 'New']);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
