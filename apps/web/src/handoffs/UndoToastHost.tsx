// The toast of a handoff that has just been sent: "Sent to N people. Undo (47 s)", counting down the 60 seconds the server
// holds it. It lives in the shell, not in the composer, so it stays while the person goes on working. Undo asks the
// server to take the handoff back and puts the draft back in the composer; at release the toast simply goes.
import { X } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ApiError } from '../api.ts';
import { Button } from '../design/components/Button.tsx';
import { IconButton } from '../design/components/IconButton.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { undoSend } from '../inbox/api.ts';
import { handoffErrorMessage } from '../inbox/errors.ts';
import { refreshInbox } from '../inbox/refresh.ts';
import { navigate } from '../navigation.ts';
import { composeUrl } from './Composer.tsx';
import { saveDraft } from './draft.ts';
import { type PendingSend, pendingSends, removePending, subscribePending } from './pending.ts';

export function UndoToastHost({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const all = useSyncExternalStore(subscribePending, pendingSends, pendingSends);
  const mine = all.filter((item) => item.workspaceId === workspaceId);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const live = mine.length > 0;
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  useEffect(() => {
    for (const item of mine) if (item.deadline <= now) removePending(item.handoffId);
  }, [mine, now]);

  const undo = async (item: PendingSend) => {
    setBusy(item.handoffId);
    try {
      await undoSend(workspaceId, item.handoffId);
      removePending(item.handoffId);
      saveDraft(workspaceId, item.draft);
      refreshInbox();
      navigate(composeUrl(item.draft.context));
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'already_released') {
        removePending(item.handoffId);
      }
      setErrors((previous) => ({
        ...previous,
        [item.handoffId]: handoffErrorMessage(locale, failure),
      }));
    } finally {
      setBusy(null);
    }
  };

  const failed = Object.entries(errors).filter(
    ([id]) => !mine.some((item) => item.handoffId === id),
  );
  if (mine.length === 0 && failed.length === 0) return null;
  return (
    <div className="toast-viewport toast-viewport--undo">
      {mine.map((item) => {
        const seconds = Math.max(0, Math.ceil((item.deadline - now) / 1000));
        const error = errors[item.handoffId];
        return (
          <div key={item.handoffId} role="status" className="toast">
            <span className="toast__message">
              {tn('handoff.compose.sent', item.count)}
              {error ? ` ${error}` : ''}
            </span>
            <Button
              variant="ghost"
              size="sm"
              loading={busy === item.handoffId}
              onClick={() => void undo(item)}
            >
              {t('handoff.undo', { seconds: String(seconds) })}
            </Button>
            <IconButton
              label={t('common.close')}
              icon={<X size={14} aria-hidden="true" />}
              tooltip={false}
              size="sm"
              onClick={() => removePending(item.handoffId)}
            />
          </div>
        );
      })}
      {failed.map(([id, text]) => (
        <div key={id} role="alert" className="toast toast--error">
          <span className="toast__message">{text}</span>
          <IconButton
            label={t('common.close')}
            icon={<X size={14} aria-hidden="true" />}
            tooltip={false}
            size="sm"
            onClick={() =>
              setErrors((previous) => {
                const next = { ...previous };
                delete next[id];
                return next;
              })
            }
          />
        </div>
      ))}
    </div>
  );
}
