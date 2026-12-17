// Sends one handoff and nothing twice. The `Idempotency-Key` belongs to the composer, not to its content: after a network
// error, a timeout or a 5xx the first request may have created the handoff, so the key is kept whatever is edited
// afterwards. If the person edits and sends again, the server answers 422 `idempotency_key_reused` (same key, other
// content): that is shown as "your earlier send may have gone through" and the person chooses "Send as new" to take a
// fresh key on purpose. The key is dropped only when the answer proves nothing was created (success, or a 4xx refusal
// other than the reused one). A second press while a send is on its way is ignored.
import { useCallback, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import type { HandoffDto } from '../inbox/types.ts';
import { type SendInput, sendHandoff } from './api.ts';

/** A random key of 32 hex digits; `randomUUID` exists only on secure origins, `getRandomValues` everywhere. */
export function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Refusals that prove nothing was created, so the key can go (anything else may have created the handoff). */
const DEFINITIVE = new Set([400, 403, 404, 409, 413, 422]);

export type SendState = {
  sending: boolean;
  error: unknown;
  /** The server knows this key with other content: the earlier send may have gone through. */
  maybeSent: boolean;
};

export function useSendHandoff(workspaceId: string): {
  state: SendState;
  send: (input: SendInput) => Promise<HandoffDto | null>;
  /** Sends with a fresh key, after the person was told the earlier send may have gone through. */
  sendAsNew: (input: SendInput) => Promise<HandoffDto | null>;
} {
  const [state, setState] = useState<SendState>({ sending: false, error: null, maybeSent: false });
  const flying = useRef(false);
  const key = useRef<string | null>(null);

  const run = useCallback(
    async (input: SendInput, fresh: boolean) => {
      if (flying.current) return null;
      flying.current = true;
      if (fresh || key.current === null) key.current = newKey();
      setState({ sending: true, error: null, maybeSent: false });
      try {
        const handoff = await sendHandoff(workspaceId, input, key.current);
        key.current = null;
        setState({ sending: false, error: null, maybeSent: false });
        return handoff;
      } catch (error) {
        const reused = error instanceof ApiError && error.code === 'idempotency_key_reused';
        if (error instanceof ApiError && DEFINITIVE.has(error.status) && !reused)
          key.current = null;
        setState({ sending: false, error, maybeSent: reused });
        return null;
      } finally {
        flying.current = false;
      }
    },
    [workspaceId],
  );

  const send = useCallback((input: SendInput) => run(input, false), [run]);
  const sendAsNew = useCallback((input: SendInput) => run(input, true), [run]);
  return { state, send, sendAsNew };
}
