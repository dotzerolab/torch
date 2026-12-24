import { useCallback, useEffect, useRef, useState } from 'react';

export type CopyState = 'idle' | 'copied' | 'failed';

/** How long "Copied" stays on screen. */
const COPIED_MS = 2500;

/**
 * Copies text to the clipboard and says how it went. The text is passed to `copy` and kept nowhere: not in this hook's
 * state, not in a ref. A refusal (no permission, no secure context) is a `failed` state, never an error thrown, so the
 * caller can tell the person to copy by hand.
 */
export function useCopy(): { state: CopyState; copy: (text: string) => Promise<void> } {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = useCallback(async (text: string) => {
    clearTimeout(timer.current);
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(text);
      setState('copied');
      timer.current = setTimeout(() => setState('idle'), COPIED_MS);
    } catch {
      setState('failed');
    }
  }, []);
  return { state, copy };
}
