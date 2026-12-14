// What the sender sees of the people they sent a handoff to: where each stands, how often they were nudged, and the two
// things the sender may do per person (nudge, close for). A recipient who is done or already closed gets neither.
import { Badge, type BadgeTone } from '../design/components/Badge.tsx';
import { Button } from '../design/components/Button.tsx';
import { useT } from '../design/locale.tsx';
import type { RecipientDto } from '../inbox/types.ts';

const TONE = {
  new: 'accent',
  downloaded: 'neutral',
  working: 'warning',
  done: 'success',
} as const satisfies Record<string, BadgeTone>;

export function RecipientTable({
  recipients,
  canAct,
  offline,
  busyId,
  onNudge,
  onClose,
}: {
  recipients: RecipientDto[];
  /** Released and not canceled: before that nobody can be nudged. */
  canAct: boolean;
  offline: boolean;
  busyId: string | null;
  onNudge: (recipient: RecipientDto) => void;
  onClose: (recipient: RecipientDto) => void;
}) {
  const t = useT();
  return (
    <table className="handoff-recipients" aria-label={t('handoff.recipients')}>
      <thead>
        <tr>
          <th scope="col">{t('handoff.recipient.person')}</th>
          <th scope="col">{t('handoff.recipient.status')}</th>
          <th scope="col">{t('handoff.recipient.nudges')}</th>
          <th scope="col">
            <span className="visually-hidden">{t('common.moreActions')}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {recipients.map((recipient) => {
          const open = recipient.status !== 'done' && recipient.closedBySender !== true;
          const name = recipient.member.name;
          return (
            <tr key={recipient.member.id}>
              <th scope="row">
                {name}
                {recipient.unreachable ? (
                  <span className="handoff-recipients__note">
                    {' '}
                    {t('handoff.recipient.deactivated')}
                  </span>
                ) : null}
              </th>
              <td>
                {recipient.closedBySender ? (
                  t('handoff.recipient.closed')
                ) : recipient.status ? (
                  <Badge tone={TONE[recipient.status]}>
                    {t(`handoff.status.${recipient.status}`)}
                  </Badge>
                ) : null}
              </td>
              <td>{recipient.nudgeCount ?? 0}</td>
              <td className="handoff-recipients__actions">
                {canAct && open ? (
                  <>
                    {recipient.unreachable ? null : (
                      <Button
                        size="sm"
                        aria-label={t('handoff.nudge.label', { name })}
                        disabled={offline}
                        loading={busyId === recipient.member.id}
                        onClick={() => onNudge(recipient)}
                      >
                        {t('handoff.nudge')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      aria-label={t('handoff.closeFor.label', { name })}
                      disabled={offline}
                      onClick={() => onClose(recipient)}
                    >
                      {t('handoff.closeFor')}
                    </Button>
                  </>
                ) : null}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
