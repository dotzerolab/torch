// The recipient's own status of a handoff: the moves forward, and Reopen once it is done. A step back is never offered
// (the server refuses it), and a handoff action is never queued, so offline everything is off.
import type { HandoffStatus } from '@torch/shared/handoff';
import { Badge } from '../design/components/Badge.tsx';
import { Button } from '../design/components/Button.tsx';
import { useT } from '../design/locale.tsx';

export type SettableStatus = Exclude<HandoffStatus, 'new'>;

export function StatusControl({
  status,
  disabled,
  busy,
  onSet,
}: {
  status: HandoffStatus;
  disabled: boolean;
  busy: boolean;
  onSet: (status: SettableStatus) => void;
}) {
  const t = useT();
  return (
    <fieldset className="handoff-status">
      <legend className="handoff-status__legend">{t('handoff.status.mine')}</legend>
      <Badge tone={status === 'done' ? 'success' : status === 'working' ? 'warning' : 'accent'}>
        {t(`handoff.status.${status}`)}
      </Badge>
      {status === 'done' ? (
        <Button size="sm" disabled={disabled} loading={busy} onClick={() => onSet('working')}>
          {t('handoff.status.reopen')}
        </Button>
      ) : (
        <>
          {status !== 'working' ? (
            <Button size="sm" disabled={disabled} loading={busy} onClick={() => onSet('working')}>
              {t('handoff.status.startWorking')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            disabled={disabled}
            loading={busy}
            onClick={() => onSet('done')}
          >
            {t('handoff.status.markDone')}
          </Button>
        </>
      )}
    </fieldset>
  );
}
