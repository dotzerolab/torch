// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { ShellContext } from '../shell/ShellContext.ts';
import { useCanEditIssue } from './useCanEditIssue.ts';

const workspace = (role: SessionWorkspace['role'], memberId = 'me'): SessionWorkspace => ({
  id: 'w',
  name: 'Workspace',
  slug: 'ws',
  memberId,
  role,
});
const withShell =
  (value: SessionWorkspace | undefined) =>
  ({ children }: { children: ReactNode }) => (
    <ShellContext.Provider
      value={value ? { workspace: value, teams: [], teamsReady: true, team: null } : undefined}
    >
      {children}
    </ShellContext.Provider>
  );

describe('useCanEditIssue', () => {
  it.each(['owner', 'admin', 'member'] as const)(
    '%s edits every issue, and the answer is one constant function',
    (role) => {
      const { result, rerender } = renderHook(() => useCanEditIssue(), {
        wrapper: withShell(workspace(role)),
      });
      const first = result.current;

      expect(first({ creator_id: 'me' })).toBe(true);
      expect(first({ creator_id: 'somebody-else' })).toBe(true);
      rerender();
      expect(result.current).toBe(first);
    },
  );

  it('a guest edits the issues they created and no other', () => {
    const { result } = renderHook(() => useCanEditIssue(), {
      wrapper: withShell(workspace('guest', 'guest-1')),
    });

    expect(result.current({ creator_id: 'guest-1' })).toBe(true);
    expect(result.current({ creator_id: 'a-member' })).toBe(false);
  });

  it('the answer follows the role of the session: a member made a guest keeps their own issues only', () => {
    let current = workspace('member', 'me');
    const { result, rerender } = renderHook(() => useCanEditIssue(), {
      wrapper: ({ children }) => withShell(current)({ children }),
    });
    expect(result.current({ creator_id: 'a-member' })).toBe(true);

    current = workspace('guest', 'me');
    rerender();

    expect(result.current({ creator_id: 'a-member' })).toBe(false);
    expect(result.current({ creator_id: 'me' })).toBe(true);
  });

  it('a screen with no shell above it offers everything: the server stays the authority', () => {
    const { result } = renderHook(() => useCanEditIssue(), { wrapper: withShell(undefined) });

    expect(result.current({ creator_id: 'anybody' })).toBe(true);
  });
});
