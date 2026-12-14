// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectsStore } from './projects-store.ts';
import type { ProjectDto } from './types.ts';

const project = (n: number, extra: Partial<ProjectDto> = {}): ProjectDto => ({
  id: `p${n}`,
  name: `Project ${n}`,
  icon: null,
  summary: '',
  leadId: null,
  status: 'started',
  startDate: null,
  targetDate: null,
  health: null,
  healthAt: null,
  createdBy: 'm',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  archivedAt: null,
  teamIds: ['t'],
  memberIds: [],
  progress: { issues: 0, done: 0, points: 0, donePoints: 0 },
  canEdit: true,
  ...extra,
});

type Page = { projects: ProjectDto[]; nextCursor: string | null };
const fetchPage = vi.fn<(workspaceId: string, cursor: string | null) => Promise<Page>>();

function make() {
  return createProjectsStore({ fetchPage });
}
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  fetchPage.mockReset();
  fetchPage.mockResolvedValue({ projects: [project(1)], nextCursor: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('projects store', () => {
  it('a burst of invalidations is one request plus at most one more after 3 s', async () => {
    const store = make();
    for (let i = 0; i < 25; i += 1) store.invalidate('w');
    await settle();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('never has more than one request in flight for a workspace', async () => {
    let release: (page: Page) => void = () => {};
    let active = 0;
    let peak = 0;
    fetchPage.mockImplementation(
      () =>
        new Promise<Page>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          release = (page) => {
            active -= 1;
            resolve(page);
          };
        }),
    );
    const store = make();
    const first = store.refresh('w');
    const second = store.refresh('w');
    const third = store.refresh('w');
    await settle();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    release({ projects: [project(1)], nextCursor: null });
    await settle();
    // The calls that came while one was in flight share one more read.
    expect(fetchPage).toHaveBeenCalledTimes(2);
    release({ projects: [project(1), project(2)], nextCursor: null });
    await Promise.all([first, second, third]);
    expect(peak).toBe(1);
    expect(store.list('w').map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('does not poll without a subscriber and polls every 30 s with one', async () => {
    const store = make();
    await store.refresh('w');
    fetchPage.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchPage).not.toHaveBeenCalled();

    const unsubscribe = store.subscribe('w', () => {});
    await settle();
    expect(fetchPage).toHaveBeenCalledTimes(1); // opening a screen reads
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchPage).toHaveBeenCalledTimes(3);

    unsubscribe();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('reads again when the window gets focus while somebody listens', async () => {
    const store = make();
    const unsubscribe = store.subscribe('w', () => {});
    await settle();
    fetchPage.mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    unsubscribe();
    fetchPage.mockClear();
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('a project that becomes invisible disappears at the next refresh', async () => {
    const store = make();
    fetchPage.mockResolvedValueOnce({ projects: [project(1), project(2)], nextCursor: null });
    await store.refresh('w');
    expect(store.byId('w', 'p2')).toBeDefined();
    fetchPage.mockResolvedValueOnce({ projects: [project(1)], nextCursor: null });
    await store.refresh('w');
    expect(store.byId('w', 'p2')).toBeUndefined();
    expect(store.list('w').map((p) => p.id)).toEqual(['p1']);
  });

  it('keeps the last copy and says so when a read fails', async () => {
    const store = make();
    await store.refresh('w');
    fetchPage.mockRejectedValueOnce(new Error('offline'));
    await store.refresh('w');
    const state = store.getSnapshot('w');
    expect(state.failed).toBe(true);
    expect(state.ready).toBe(true);
    expect(store.list('w').map((p) => p.id)).toEqual(['p1']);
    await store.refresh('w');
    expect(store.getSnapshot('w').failed).toBe(false);
  });

  it('drops a project the server says is gone', async () => {
    const store = make();
    await store.refresh('w');
    store.drop('w', 'p1');
    expect(store.byId('w', 'p1')).toBeUndefined();
    expect(store.list('w')).toEqual([]);
  });

  it('sign-out empties the store and drops a read that was on its way', async () => {
    const store = make();
    await store.refresh('w');
    let release: (page: Page) => void = () => {};
    fetchPage.mockImplementationOnce(
      () =>
        new Promise<Page>((resolve) => {
          release = resolve;
        }),
    );
    const late = store.refresh('w');
    await settle();
    store.reset();
    release({ projects: [project(9)], nextCursor: null });
    await late;
    expect(store.list('w')).toEqual([]);
    expect(store.getSnapshot('w').ready).toBe(false);
  });

  it('500 projects load in pages of 200 and the store answers byId in O(1)', async () => {
    const all = Array.from({ length: 500 }, (_, i) => project(i));
    fetchPage.mockImplementation(async (_w, cursor) => {
      const from = cursor === null ? 0 : Number(cursor);
      const to = Math.min(from + 200, 500);
      return { projects: all.slice(from, to), nextCursor: to < 500 ? String(to) : null };
    });
    const store = make();
    await store.refresh('w');
    expect(fetchPage.mock.calls.map((call) => call[1])).toEqual([null, '200', '400']);
    expect(store.list('w')).toHaveLength(500);
    const snapshot = store.getSnapshot('w');
    expect(snapshot.byId).toBeInstanceOf(Map);
    expect(snapshot.byId.get('p499')?.name).toBe('Project 499');
  });

  it('keeps workspaces apart', async () => {
    const store = make();
    fetchPage.mockImplementation(async (workspaceId) => ({
      projects: [project(workspaceId === 'a' ? 1 : 2)],
      nextCursor: null,
    }));
    await store.refresh('a');
    await store.refresh('b');
    expect(store.list('a').map((p) => p.id)).toEqual(['p1']);
    expect(store.list('b').map((p) => p.id)).toEqual(['p2']);
  });
});

describe('sign-out', () => {
  it('runSignOut empties what the screens keep in memory', async () => {
    const { runSignOut } = await import('../sync/sign-out.ts');
    const store = make();
    await store.refresh('w');
    expect(store.list('w')).toHaveLength(1);
    await runSignOut({
      workspaceIds: ['w'],
      pendingCount: async () => 0,
      confirm: async () => true,
      logout: async () => {},
      wipeWorkspace: async () => {},
      forgetMemory: () => store.reset(),
      navigate: () => {},
    });
    expect(store.list('w')).toEqual([]);
  });

  it('empties it even when the wipe of the device fails', async () => {
    const { runSignOut } = await import('../sync/sign-out.ts');
    const store = make();
    await store.refresh('w');
    await runSignOut({
      workspaceIds: ['w'],
      pendingCount: async () => 0,
      confirm: async () => true,
      logout: async () => {},
      wipeWorkspace: async () => {
        throw new Error('locked');
      },
      forgetMemory: () => store.reset(),
      navigate: () => {},
    });
    expect(store.list('w')).toEqual([]);
  });
});
