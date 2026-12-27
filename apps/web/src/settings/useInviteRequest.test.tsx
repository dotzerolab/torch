// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useInviteRequest } from './useInviteRequest.ts';

const teams = [
  { id: 't-eng', key: 'ENG' },
  { id: 't-ops', key: 'OPS' },
];
const emails = new Map([['m1', 'nora@example.test']]);

beforeEach(() => window.history.replaceState({}, '', '/settings/members?invite=m1&teams=ENG,NOPE'));
afterEach(() => window.history.replaceState({}, '', '/'));

describe('useInviteRequest', () => {
  it('asks for nothing until the teams and the addresses are known', async () => {
    const { result, rerender } = renderHook(
      ({ ready, map }: { ready: boolean; map: ReadonlyMap<string, string> | null }) =>
        useInviteRequest(teams, ready, map),
      {
        initialProps: { ready: false, map: null } as {
          ready: boolean;
          map: ReadonlyMap<string, string> | null;
        },
      },
    );
    expect(result.current).toBeNull();
    rerender({ ready: true, map: null });
    expect(result.current).toBeNull();
    expect(window.location.search).toContain('invite=m1');

    rerender({ ready: true, map: emails });

    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current).toMatchObject({ email: 'nora@example.test', teamIds: ['t-eng'] });
  });

  it('clears the address at once, so a reload does not open the form again, and the address of the page never held the email', async () => {
    const { result } = renderHook(() => useInviteRequest(teams, true, emails));

    await waitFor(() => expect(result.current).not.toBeNull());
    expect(window.location.search).toBe('');
  });

  it('a member nobody lists opens nothing, and still clears the address', async () => {
    window.history.replaceState({}, '', '/settings/members?invite=gone&teams=ENG');
    const { result } = renderHook(() => useInviteRequest(teams, true, emails));

    await waitFor(() => expect(window.location.search).toBe(''));
    await act(async () => {});
    expect(result.current).toBeNull();
  });
});
