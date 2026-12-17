// Sends one handoff and nothing twice. The `Idempotency-Key` belongs to the content: pressing Retry after a network
// failure sends the same content with the same key (so the server answers with what it already did), while a changed
// content gets a new key (the server refuses a known key with other content). A second press while one send is on its
// way is ignored.
import { useCallback, useRef, useState } from 'react';
import type { HandoffDto } from '../inbox/types.ts';
import { type SendInput, sendHandoff } from './api.ts';

/** A random key of 32 hex digits; `randomUUID` exists only on secure origins, `getRandomValues` everywhere. */
export function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export type SendState = { sending: boolean; error: unknown };

export function useSendHandoff(workspaceId: string): {
  state: SendState;
  send: (input: SendInput) => Promise<HandoffDto | null>;
  /** Forget the key and the error (the content was replaced). */
  reset: () => void;
} {
  const [state, setState] = useState<SendState>({ sending: false, error: null });
  const flying = useRef(false);
  const current = useRef<{ fingerprint: string; key: string } | null>(null);

  const send = useCallback(
    async (input: SendInput) => {
      if (flying.current) return null;
      flying.current = true;
      const fingerprint = JSON.stringify(input);
      if (current.current?.fingerprint !== fingerprint) {
        current.current = { fingerprint, key: newKey() };
      }
      setState({ sending: true, error: null });
      try {
        const handoff = await sendHandoff(workspaceId, input, current.current.key);
        current.current = null;
        setState({ sending: false, error: null });
        return handoff;
      } catch (error) {
        setState({ sending: false, error });
        return null;
      } finally {
        flying.current = false;
      }
    },
    [workspaceId],
  );

  const reset = useCallback(() => {
    current.current = null;
    setState({ sending: false, error: null });
  }, []);

  return { state, send, reset };
}
