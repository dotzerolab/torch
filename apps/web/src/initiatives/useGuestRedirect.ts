import { useEffect } from 'react';
import { navigate } from '../navigation.ts';
import { useShell } from '../shell/ShellContext.ts';

/**
 * Initiatives are not for guests: a guest who types the address is sent home, and the screen asks the server for nothing.
 * Returns true while the person is a guest (draw nothing, read nothing).
 */
export function useGuestRedirect(): boolean {
  const { workspace } = useShell();
  const guest = workspace.role === 'guest';
  useEffect(() => {
    if (guest) navigate('/', { replace: true });
  }, [guest]);
  return guest;
}
