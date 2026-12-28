import { tn } from '@torch/shared/i18n';
import type { ImportReport } from '@torch/shared/import-access';
import { Badge } from '../../design/components/Badge.tsx';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { NO_TEAM_CODE } from './note-codes.ts';
import type { Pending } from './pending.ts';

/**
 * Who will see which team here, and who of them does not see it in Linear (a person with no Linear account, a guest there who
 * is a member here). The extra people are in a warning colour, named with the reason, and one tick confirms them all. A team can
 * be made private here instead, which is kept for the next check.
 */
export function ExposureTable({
  report,
  confirmed,
  onConfirmedChange,
  pending,
  onPrivate,
  readOnly,
}: {
  report: ImportReport;
  confirmed: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  /** The teams already chosen to be made private, waiting for the next check. */
  pending: Pending;
  onPrivate: (teamExternalId: string, on: boolean) => void;
  /** After an import there is nothing left to confirm or change. */
  readOnly?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const byTeam = new Map(report.exposure.map((entry) => [entry.teamExternalId, entry]));
  const teams = report.teams.filter((team) => !team.blocked);
  const anyExtra = report.exposure.some((entry) => entry.extra.length > 0);
  const noTeam = report.noteCounts.some((entry) => entry.code === NO_TEAM_CODE);
  return (
    <>
      {!anyExtra ? <p className="settings-note">{t('import.exposure.none')}</p> : null}
      {teams.length > 0 ? (
        <div className="table-wrap">
          <table className="table import-exposure" aria-label={t('import.report.exposure.title')}>
            <thead>
              <tr>
                <th scope="col">{t('import.exposure.team')}</th>
                <th scope="col">{t('import.exposure.who')}</th>
              </tr>
            </thead>
            <tbody>
              {teams.map((team) => {
                const entry = byTeam.get(team.externalId);
                const extra = entry?.extra ?? [];
                return (
                  <tr key={team.externalId} data-extra={extra.length > 0}>
                    <th scope="row" className="import-cell-top">
                      <span className="import-exposure__team">
                        {team.name} <span className="checklist__key">{team.key}</span>
                      </span>
                      {team.effectivePrivate ? (
                        <Badge>{t('import.exposure.privateHere')}</Badge>
                      ) : null}
                    </th>
                    <td className="import-cell-top">
                      <p className="import-exposure__count">
                        {tn(locale, 'import.exposure.sees', entry?.sees.length ?? team.members)}
                      </p>
                      {extra.length > 0 ? (
                        <div className="import-exposure__extra">
                          <p className="import-exposure__warning">{t('import.exposure.extra')}</p>
                          <ul>
                            {extra.map((person) => (
                              <li key={person.memberId}>
                                <strong>{person.name}</strong>{' '}
                                <span>({t(`import.exposure.why.${person.why}`)})</span>
                              </li>
                            ))}
                          </ul>
                          {!readOnly && !team.effectivePrivate ? (
                            pending.privateTeams.includes(team.externalId) ? (
                              <p className="import-exposure__queued">
                                {t('import.exposure.private.pending')}{' '}
                                <Button size="sm" onClick={() => onPrivate(team.externalId, false)}>
                                  {t('import.exposure.private.undo')}
                                </Button>
                              </p>
                            ) : (
                              <Button size="sm" onClick={() => onPrivate(team.externalId, true)}>
                                {t('import.exposure.private')}
                              </Button>
                            )
                          ) : null}
                        </div>
                      ) : null}
                      {entry && entry.pending.length > 0 ? (
                        <p className="settings-note">
                          {t('import.exposure.pending', { count: String(entry.pending.length) })}
                        </p>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {noTeam ? (
        <div className="import-exposure__no-team">
          <h4 className="import-group__title">{t(`import.note.${NO_TEAM_CODE}.title`)}</h4>
          <p className="settings-note">{t(`import.note.${NO_TEAM_CODE}`)}</p>
        </div>
      ) : null}
      {anyExtra && !readOnly ? (
        <label className="checklist__item import-exposure__tick">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => onConfirmedChange(event.target.checked)}
          />
          <span>{t('import.exposure.confirm')}</span>
        </label>
      ) : null}
    </>
  );
}
