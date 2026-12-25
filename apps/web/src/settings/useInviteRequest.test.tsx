// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useInviteRequest } from './useInviteRequest.ts';

const teams = [
  { id: 't-eng', key: 'ENG' },
  { id: 't-ops', key: 'OPS' },
];

afterEach(() => window.history.replaceState({}, '', '/'));

describe('useInviteRequest', () => {
  it('turns the address into an invite request with the ids of the teams the person sees, and clears the address', () => {
    window.history.replaceState(
      {},
      '',
      '/settings/members?invite=nora%40example.test&teams=ENG,GONE,OPS',
    );

    const { result } = renderHook(() => useInviteRequest(teams, true));

    expect(result.current).toEqual({
      email: 'nora@example.test',
      teamIds: ['t-eng', 't-ops'],
      seq: 1,
    });
    expect(window.location.pathname + window.location.search).toBe('/settings/members');
  });

  it('waits for the teams: the address is kept until they are known', () => {
    window.history.replaceState({}, '', '/settings/members?invite=nora%40example.test&teams=ENG');

    const { result, rerender } = renderHook(({ ready }) => useInviteRequest(teams, ready), {
      initialProps: { ready: false },
    });
    expect(result.current).toBeNull();
    expect(window.location.search).toContain('invite=');

    act(() => rerender({ ready: true }));

    expect(result.current).toMatchObject({ email: 'nora@example.test', teamIds: ['t-eng'] });
  });

  it('asks for nothing when the address asks for nothing', () => {
    window.history.replaceState({}, '', '/settings/members');

    const { result } = renderHook(() => useInviteRequest(teams, true));

    expect(result.current).toBeNull();
  });
});
