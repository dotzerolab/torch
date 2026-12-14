// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeProject, makeTeam } from '../planning/testing.ts';

const source = (rows: unknown[]) => ({
  toArray: rows,
  isReady: () => true,
  onFirstReady: () => () => {},
  subscribeChanges: () => ({ unsubscribe() {} }),
});
// The same source for the same shape, as the real hooks give: a new one every render would never settle.
const sources = new Map<string, ReturnType<typeof source>>();
const stable = (key: object) => {
  const id = JSON.stringify(key);
  let found = sources.get(id);
  if (!found) {
    found = source([]);
    sources.set(id, found);
  }
  return found;
};
vi.mock('../sync/snapshot-hooks.ts', () => ({
  useSnapshot: (key: object) => stable(key),
  // Per team: its states, then its labels.
  useSnapshots: (keys: object[]) => keys.map(stable),
}));
const EMPTY_ROWS: never[] = [];
vi.mock('@tanstack/react-db', () => ({
  useLiveQuery: () => ({ data: EMPTY_ROWS, isReady: true }),
}));
vi.mock('../comments/useMembers.ts', () => ({
  useMembers: () => ({ members: EMPTY_ROWS, byId: new Map(), ready: true, nameOf: () => '' }),
}));

const issue = (n: number, teamId: string, labelIds: string[] = []) => ({
  id: `i${n}`,
  teamId,
  number: n,
  title: `Issue ${n}`,
  stateId: 's1',
  priority: 0,
  estimate: null,
  assigneeId: null,
  creatorId: 'me',
  parentId: null,
  cycleId: null,
  projectId: 'p',
  projectMilestoneId: null,
  dueDate: null,
  sortOrder: n,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
  labelIds,
});
const api = vi.hoisted(() => ({ fetchProjectIssues: vi.fn() }));
vi.mock('../planning/projects-api.ts', () => api);

const { useProjectIssues } = await import('./useProjectIssues.ts');

const ENG = makeTeam('ENG');
const OPS = makeTeam('OPS');

describe('useProjectIssues', () => {
  it('builds rows for the issues of teams the person sees, with their labels, and no row for another team', async () => {
    api.fetchProjectIssues.mockResolvedValue([
      issue(1, ENG.id, ['l1']),
      issue(2, OPS.id),
      issue(3, 'hidden'),
    ]);
    const project = makeProject(1, { teamIds: [ENG.id, OPS.id, 'hidden'] });
    const { result } = renderHook(() => useProjectIssues('w', project, [ENG, OPS]));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.rows.map((row) => row.identifier)).toEqual(['ENG-1', 'OPS-2']);
    expect(result.current.rows[0]?.labelIds).toEqual(['l1']);
    expect(result.current.data.teamKeys?.get(ENG.id)).toBe('ENG');
  });

  it('reads only the teams the person sees: a project team they cannot see opens no snapshot', async () => {
    api.fetchProjectIssues.mockResolvedValue([]);
    const project = makeProject(1, { teamIds: [ENG.id, 'hidden'] });
    const { result } = renderHook(() => useProjectIssues('w', project, [ENG]));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect([...(result.current.data.teamKeys?.keys() ?? [])]).toEqual([ENG.id]);
  });
});
