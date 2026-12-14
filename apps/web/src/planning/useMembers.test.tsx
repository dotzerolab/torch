// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const shapes = vi.hoisted(() => ({ asked: [] as unknown[] }));
vi.mock('../sync/shapes.ts', () => ({
  useShape: (key: unknown) => {
    shapes.asked.push(key);
    return { id: 'c' };
  },
}));
vi.mock('@tanstack/react-db', () => ({
  useLiveQuery: () => ({
    isReady: true,
    data: [
      { id: 'a', name: 'Ann', role: 'member', kind: 'person', deactivated_at: null },
      { id: 'b', name: 'Bob', role: 'member', kind: 'service', deactivated_at: null },
      {
        id: 'c',
        name: 'Cat',
        role: 'member',
        kind: 'person',
        deactivated_at: '2026-01-01T00:00:00Z',
      },
    ],
  }),
}));

const { useMembers } = await import('./useMembers.ts');

describe('useMembers', () => {
  it('reads the members shape the app already has open, and nothing else', () => {
    shapes.asked.length = 0;
    const { result } = renderHook(() => useMembers('w'));
    expect(shapes.asked).toEqual([{ kind: 'members', workspaceId: 'w' }]);
    expect(result.current.ready).toBe(true);
    expect(result.current.members.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    expect(result.current.byId.get('c')?.name).toBe('Cat');
  });
});
