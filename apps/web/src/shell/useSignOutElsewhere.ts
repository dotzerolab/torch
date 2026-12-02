import { useEffect } from 'react';
import { letGoOfDevice } from '../sync/sign-out.ts';
import { listenForSignOut } from '../sync/tabs.ts';

/**
 * Another tab of this browser signs out: this tab lets go of the device (its store, its outbox) because the files cannot
 * be removed under it, and goes to the sign-in page once the sign-out is over.
 */
export function useSignOutElsewhere(): void {
  useEffect(
    () =>
      listenForSignOut(
        () => letGoOfDevice(),
        () => window.location.assign('/login'),
      ),
    [],
  );
}
