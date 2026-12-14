import { useCallback, useEffect, useRef, useState } from 'react';
import { onInboxChanged } from './refresh.ts';

/** How often a visible tab reads again. */
export const POLL_MS = 30_000;

export type Polled<T> = {
  data: T | undefined;
  /** No answer yet and no failure yet. */
  loading: boolean;
  /** The last read failed; `data` is still the last good answer. */
  error: unknown;
  refresh: () => Promise<void>;
};

/**
 * A REST read that stays fresh: it reads when it mounts and whenever `key` changes, every 30 seconds while the tab is
 * visible (nothing is read while it is hidden, and coming back reads at once), when the window gets focus, and when a
 * local action calls `refreshInbox`. A failed read keeps the last answer and sets `error`; the next good one clears it.
 */
export function usePolled<T>(key: string, load: () => Promise<T>): Polled<T> {
  const [state, setState] = useState<{ key: string; data?: T; error: unknown }>({
    key,
    error: null,
  });
  const loader = useRef(load);
  loader.current = load;
  const latest = useRef(0);
  const mounted = useRef(true);
  const current = useRef(key);
  current.current = key;

  const refresh = useCallback(async () => {
    const mine = ++latest.current;
    const asked = current.current;
    try {
      const data = await loader.current();
      if (!mounted.current || mine !== latest.current) return;
      setState({ key: asked, data, error: null });
    } catch (error) {
      if (!mounted.current || mine !== latest.current) return;
      setState((previous) =>
        previous.key === asked ? { ...previous, error } : { key: asked, error },
      );
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the reason to read again
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const visible = () => document.visibilityState === 'visible';
    const timer = setInterval(() => {
      if (visible()) void refresh();
    }, POLL_MS);
    const onFocus = () => void refresh();
    const onVisibility = () => {
      if (visible()) void refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const stop = onInboxChanged(() => void refresh());
    return () => {
      mounted.current = false;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [key, refresh]);

  const mine = state.key === key;
  const data = mine ? state.data : undefined;
  const error = mine ? state.error : null;
  return { data, loading: data === undefined && error === null, error, refresh };
}
