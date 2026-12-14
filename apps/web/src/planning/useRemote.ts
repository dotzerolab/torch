// A read over REST that a screen keeps fresh: read when it opens, when the window gets focus, every 30 s while it is open,
// and when the screen asks (after its own write). A 404 means the thing is gone for this person; any other failure keeps the
// last answer and says so. An answer that arrives after a newer one was asked for is dropped.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { POLL_MS } from './projects-store.ts';

export type Remote<T> = {
  data: T | undefined;
  /** `loading` until the first answer; `gone` for a 404; `failed` when the last read did not reach the server. */
  status: 'loading' | 'ready' | 'gone' | 'failed';
  reload: () => Promise<void>;
};

export function useRemote<T>(load: () => Promise<T>, key: string, onGone?: () => void): Remote<T> {
  const [state, setState] = useState<{
    key: string;
    data: T | undefined;
    status: Remote<T>['status'];
  }>({
    key,
    data: undefined,
    status: 'loading',
  });
  const latest = useRef({ load, onGone, key });
  latest.current = { load, onGone, key };
  const asked = useRef(0);

  const reload = useCallback(async () => {
    const ticket = ++asked.current;
    const forKey = latest.current.key;
    try {
      const data = await latest.current.load();
      if (ticket === asked.current) setState({ key: forKey, data, status: 'ready' });
    } catch (failure) {
      if (ticket !== asked.current) return;
      if (failure instanceof ApiError && failure.status === 404) {
        setState({ key: forKey, data: undefined, status: 'gone' });
        latest.current.onGone?.();
      } else {
        setState((previous) => ({
          key: forKey,
          data: previous.key === forKey ? previous.data : undefined,
          status: 'failed',
        }));
      }
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` names what is read: a new one starts over
  useEffect(() => {
    void reload();
    const again = () => void reload();
    window.addEventListener('focus', again);
    const timer = setInterval(again, POLL_MS);
    return () => {
      asked.current += 1;
      window.removeEventListener('focus', again);
      clearInterval(timer);
    };
  }, [key, reload]);

  // What was read for another key is not an answer for this one.
  return state.key === key ? { ...state, reload } : { data: undefined, status: 'loading', reload };
}
