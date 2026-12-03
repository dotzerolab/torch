// A shell above a screen under test: the workspace role and member the person has, which is all `useCanEditIssue` reads.
import type { ReactNode } from 'react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { ShellContext } from '../shell/ShellContext.ts';

export function WithRole({
  as: role,
  memberId = 'me',
  children,
}: {
  as: SessionWorkspace['role'];
  memberId?: string;
  children: ReactNode;
}) {
  const workspace: SessionWorkspace = { id: 'w', name: 'Workspace', slug: 'ws', memberId, role };
  return (
    <ShellContext.Provider value={{ workspace, teams: [], teamsReady: true, team: null }}>
      {children}
    </ShellContext.Provider>
  );
}
