import { useSyncExternalStore } from 'react';
import { useT, useTn } from '../design/locale.tsx';
import {
  needsSignIn,
  pendingCount,
  subscribeNeedsSignIn,
  subscribePending,
} from '../sync/outbox.ts';

function subscribeOnline(callback: () => void) {
  window.addEventListener('online', callback);
  window.addEventListener('offline', callback);
  return () => {
    window.removeEventListener('online', callback);
    window.removeEventListener('offline', callback);
  };
}

/**
 * A line above the page while the connection is down or changes are still waiting to reach the server ("Offline, 3
 * waiting"). Nothing shows when the connection is up and the queue is empty. When the session ended while changes were
 * waiting (the server answered 401), the line says so and links to the sign-in: they are sent once the person signs in.
 */
export function OfflineBanner({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const tn = useTn();
  const online = useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
  const count = useSyncExternalStore(
    subscribePending,
    () => pendingCount(workspaceId),
    () => 0,
  );
  const signInNeeded = useSyncExternalStore(
    subscribeNeedsSignIn,
    () => needsSignIn(workspaceId),
    () => false,
  );
  if (signInNeeded && count > 0) {
    return (
      <div className="shell-offline" role="status" data-testid="offline-banner">
        {tn('shell.signInToSend', count)}{' '}
        <a href="/login" data-testid="offline-sign-in">
          {t('auth.login.title')}
        </a>
      </div>
    );
  }
  if (online && count === 0) return null;
  const text = !online
    ? count > 0
      ? t('shell.offline', { count: String(count) })
      : t('shell.offline.none')
    : t('shell.pending', { count: String(count) });
  return (
    <div className="shell-offline" role="status" data-testid="offline-banner">
      {text}
    </div>
  );
}
