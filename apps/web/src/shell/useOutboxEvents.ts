import { useEffect } from 'react';
import { useToast } from '../design/components/Toast.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { issueEditPath, mutationErrorMessage } from '../errors.ts';
import { createDialog } from '../issues/create-store.ts';
import { outbox } from '../sync/outbox.ts';

/**
 * What the page does with the outbox while a workspace is open: sends the writes the last visit left behind, and says so
 * when the server refuses one or the person lost the team it touched and no screen is waiting on it.
 */
export function useOutboxEvents(workspaceId: string): void {
  const t = useT();
  const locale = useLocale();
  const { show } = useToast();
  useEffect(() => {
    // A device without IndexedDB cannot hold a queue: there is nothing to resume.
    void outbox.resume(workspaceId).catch(() => {});
  }, [workspaceId]);
  // A write that is made but not yet on the device is lost if the page ends now: the browser asks first. The listener
  // exists only while there is such a write (it is a matter of tens of milliseconds), because one that is always
  // registered can keep a page out of the back/forward cache.
  useEffect(() => {
    let listening = false;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // The browser shows its own text; some browsers still need a return value to ask at all.
      event.returnValue = '';
    };
    const follow = () => {
      const unsaved = outbox.unsavedCount() > 0;
      if (unsaved === listening) return;
      listening = unsaved;
      if (unsaved) window.addEventListener('beforeunload', warn);
      else window.removeEventListener('beforeunload', warn);
    };
    const stop = outbox.subscribeUnsaved(follow);
    follow();
    return () => {
      stop();
      if (listening) window.removeEventListener('beforeunload', warn);
    };
  }, []);
  useEffect(
    () =>
      outbox.subscribeDropped((write, error, handled) => {
        // An issue the server refused was made in a dialog that is long closed: say which one, and let the person edit it.
        if (write.meta?.kind === 'issue.create' && error.kind === 'rejected') {
          const { draft } = write.meta;
          show({
            message: t('issues.create.rejected', {
              title: draft.title,
              message: mutationErrorMessage(locale, error),
            }),
            tone: 'error',
            actionLabel: t('issues.create.editAgain'),
            onAction: () => {
              const { externalRef: _imported, ...defaults } = draft;
              createDialog.open(defaults);
            },
          });
          return;
        }
        // A screen that is still waiting on the write shows the refusal itself; this is for the ones nobody waits on.
        // A write dropped because the team was lost is always told: the screen of that team leaves with the team, and
        // its own message with it.
        if (handled && error.kind !== 'lost-access') return;
        const subject = issueEditPath(write.path) ? 'issue' : undefined;
        show({
          message: t('shell.writeDropped', {
            message: mutationErrorMessage(locale, error, subject),
          }),
          tone: 'error',
        });
      }),
    [show, t, locale],
  );
}
