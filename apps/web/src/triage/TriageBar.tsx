// What sits above the queue: which team, how many issues wait, and the three actions on the current issue with their keys.
import { Button } from '../design/components/Button.tsx';
import { Kbd } from '../design/components/Kbd.tsx';
import { useT, useTn } from '../design/locale.tsx';

export function TriageBar({
  teamName,
  count,
  currentIdentifier,
  announcement,
  onAccept,
  onDecline,
  onDuplicate,
}: {
  teamName: string;
  count: number;
  /** The issue the keys act on; null when the queue is empty. */
  currentIdentifier: string | null;
  /** What the last action did, for assistive technology. */
  announcement: string;
  onAccept: () => void;
  onDecline: () => void;
  onDuplicate: () => void;
}) {
  const t = useT();
  const tn = useTn();
  const idle = currentIdentifier === null;
  return (
    <header className="triage__bar">
      <h2 className="triage__title">{t('triage.title', { team: teamName })}</h2>
      <p className="triage__count">{tn('triage.waiting', count)}</p>
      <div className="triage__actions">
        <Button size="sm" variant="primary" disabled={idle} onClick={onAccept}>
          {t('triage.accept')}
          <Kbd keys="a" />
        </Button>
        <Button size="sm" disabled={idle} onClick={onDecline}>
          {t('triage.decline')}
          <Kbd keys="d" />
        </Button>
        <Button size="sm" disabled={idle} onClick={onDuplicate}>
          {t('triage.duplicate')}
          <Kbd keys="m" />
        </Button>
      </div>
      <p className="triage__hint">
        <Kbd keys="j" />
        <Kbd keys="k" />
        {t('triage.hint.move')}
        <Kbd keys="enter" />
        {t('triage.hint.open')}
      </p>
      <p
        className="triage__announcement"
        role="status"
        aria-live="polite"
        data-testid="triage-announcement"
      >
        {announcement}
      </p>
    </header>
  );
}
