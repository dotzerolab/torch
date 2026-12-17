// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real `signOutWorkspaces` with its own default deps; only the session, the device and the other tabs are stood in for.
vi.mock('../auth/useSession.ts', () => ({ signOut: vi.fn(async () => {}) }));
vi.mock('../sync/outbox.ts', () => ({
  outbox: { storedCount: vi.fn(async () => 0), wipe: vi.fn(async () => {}), close: vi.fn() },
}));
vi.mock('../sync/persistence.ts', () => ({
  closeAllStores: vi.fn(async () => {}),
  wipeWorkspaceStore: vi.fn(async () => {}),
}));
vi.mock('../sync/tabs.ts', () => ({
  announceSignOut: vi.fn(async () => {}),
  announceSignedOut: vi.fn(),
}));
vi.mock('../api.ts', () => ({
  apiFetch: vi.fn(async () => ({
    projects: [{ id: 'p1', name: 'Apollo', teamIds: [], memberIds: [] }],
    nextCursor: null,
  })),
}));

const { projectsStore } = await import('./projects-store.ts');
const { signOutWorkspaces } = await import('../sync/sign-out.ts');
const { loadDraft, saveDraft } = await import('../handoffs/draft.ts');

const assign = vi.fn();
const realLocation = window.location;
beforeEach(() => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...realLocation, assign },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  assign.mockReset();
});

describe('signing out', () => {
  it('empties the projects the screens keep in memory, through the default wiring', async () => {
    await projectsStore.refresh('w');
    expect(projectsStore.getSnapshot('w').projects).toHaveLength(1);
    expect(projectsStore.getSnapshot('w').ready).toBe(true);

    await expect(signOutWorkspaces(['w'], async () => true)).resolves.toBe('signed-out');

    expect(projectsStore.getSnapshot('w').projects).toEqual([]);
    expect(projectsStore.getSnapshot('w').ready).toBe(false);
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('sign-out removes the handoff draft of every workspace', async () => {
    const draft = {
      title: 'Private',
      body: 'Secret text',
      message: '',
      project: '',
      recipientIds: ['a'],
    };
    saveDraft('w', draft);
    saveDraft('w2', draft);
    saveDraft('not-mine', draft);
    await expect(signOutWorkspaces(['w', 'w2'], async () => true)).resolves.toBe('signed-out');
    expect(loadDraft('w')).toBeNull();
    expect(loadDraft('w2')).toBeNull();
    // Only the signed-out workspaces are wiped: this is a list, not a sweep of the whole storage.
    expect(loadDraft('not-mine')).not.toBeNull();
  });
});
