// The two questions a triage action may ask: a comment for the reporter when declining, and the issue that was
// reported first when marking a duplicate. Each is a dialog that the keyboard can finish: Escape cancels, Ctrl or Cmd with
// Enter declines, Enter in the search chooses the first match.
import { type FormEvent, useId, useMemo, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { Input } from '../design/components/Input.tsx';
import { Textarea } from '../design/components/Textarea.tsx';
import { useT } from '../design/locale.tsx';
import { relationCandidates } from '../issues/model/detail.ts';
import type { IssueRow } from '../issues/model/engine.ts';

const MAX_MATCHES = 8;

export function DeclineDialog({
  row,
  onDecline,
  onClose,
}: {
  row: IssueRow;
  /** Declines with the comment, or without one when it is empty. */
  onDecline: (comment: string | undefined) => void;
  onClose: () => void;
}) {
  const t = useT();
  const fieldId = useId();
  const [comment, setComment] = useState('');
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    onDecline(comment.trim() === '' ? undefined : comment.trim());
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('triage.decline.title', { identifier: row.identifier })}
    >
      <form className="triage-dialog" onSubmit={submit}>
        <label htmlFor={fieldId}>{t('triage.decline.comment')}</label>
        <Textarea
          id={fieldId}
          autoFocus
          rows={4}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) submit();
          }}
        />
        <p className="triage-dialog__hint">{t('triage.decline.hint')}</p>
        <div className="triage-dialog__buttons">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary">
            {t('triage.decline.confirm')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function DuplicateDialog({
  row,
  rows,
  onChoose,
  onClose,
}: {
  row: IssueRow;
  /** The issues the person can pick: those of the team, which are the ones the person sees. */
  rows: readonly IssueRow[];
  onChoose: (original: IssueRow) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const found = useMemo(
    () => relationCandidates(rows, query, { selfId: row.id, taken: new Set(), limit: MAX_MATCHES }),
    [rows, query, row.id],
  );
  const choose = (original: IssueRow) => {
    onChoose(original);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('triage.duplicate.title', { identifier: row.identifier })}
    >
      <form
        className="triage-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          const first = found[0];
          if (first) choose(first);
        }}
      >
        <Input
          type="search"
          autoFocus
          aria-label={t('triage.duplicate.search')}
          placeholder={t('triage.duplicate.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query.trim() === '' ? null : found.length === 0 ? (
          <p className="triage-dialog__hint">{t('triage.duplicate.none')}</p>
        ) : (
          <ul className="triage-dialog__results" aria-label={t('triage.duplicate.results')}>
            {found.map((candidate) => (
              <li key={candidate.id}>
                <Button size="sm" variant="ghost" onClick={() => choose(candidate)}>
                  {`${candidate.identifier} ${candidate.issue.title}`}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </form>
    </Dialog>
  );
}
