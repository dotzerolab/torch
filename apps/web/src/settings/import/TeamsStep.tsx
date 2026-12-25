import { tn } from '@torch/shared/i18n';
import type { ImportSourceTeam } from '@torch/shared/import-access';
import { useId } from 'react';
import { Badge } from '../../design/components/Badge.tsx';
import { Button } from '../../design/components/Button.tsx';
import { useLocale, useT } from '../../design/locale.tsx';
import { type Choice, privateThere, withPrivate, withTeam } from './choice.ts';
import { FailureNote } from './FailureNote.tsx';
import type { Failure } from './messages.ts';

/**
 * Step two: the teams the key sees, to pick from, with what each becomes here. The list is only what the key can see: a private
 * team that its owner is not in is not in it, and the page says so. Nothing is sent from here but the choice.
 */
export function TeamsStep({
  teams,
  choice,
  onChange,
  onSubmit,
  onBack,
  busy,
  error,
  keyOwnerIsAdmin = false,
}: {
  teams: ImportSourceTeam[];
  choice: Choice;
  onChange: (choice: Choice) => void;
  onSubmit: () => void;
  onBack: () => void;
  busy: boolean;
  error: Failure | null;
  /** The key belongs to an administrator of the source: more than an import needs. */
  keyOwnerIsAdmin?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const ids = useId();
  const chosen = teams.filter((team) => choice.teamIds.includes(team.id));
  const none = chosen.length === 0;

  return (
    <div className="import-step" data-testid="import-teams">
      <section className="settings-section" aria-labelledby={`${ids}-title`}>
        <h3 className="settings-section__title" id={`${ids}-title`}>
          {t('import.teams.title')}
        </h3>
        <p className="settings-note">{t('import.teams.hint')}</p>
        {keyOwnerIsAdmin ? <p className="settings-note">{t('import.connect.adminKey')}</p> : null}
        <ul className="import-teams">
          {teams.map((team) => {
            const isChosen = choice.teamIds.includes(team.id);
            const alreadyPrivate = privateThere(team);
            return (
              <li
                key={team.id}
                className="import-teams__row"
                aria-labelledby={`${ids}-${team.id}`}
                data-chosen={isChosen}
              >
                <label className="import-teams__main">
                  <input
                    type="checkbox"
                    checked={isChosen}
                    onChange={(event) => {
                      const next = withTeam(choice, team.id, event.target.checked);
                      // A team that is private in the source is private here: ticked for the person, who sees it.
                      onChange(
                        event.target.checked && alreadyPrivate
                          ? withPrivate(next, team.id, true)
                          : next,
                      );
                    }}
                  />
                  <span className="import-teams__name" id={`${ids}-${team.id}`}>
                    {team.name}
                  </span>
                  <span className="checklist__key">{team.key}</span>
                </label>
                <span className="import-teams__meta">
                  {alreadyPrivate ? <Badge>{t('import.teams.privateThere')}</Badge> : null}
                  {team.retired ? <Badge tone="warning">{t('import.teams.retired')}</Badge> : null}
                  <span>{tn(locale, 'import.teams.issues', team.issues)}</span>
                </span>
                <label className="import-teams__private" title={t('import.teams.privateHere.hint')}>
                  <input
                    type="checkbox"
                    checked={
                      isChosen && (alreadyPrivate || choice.privateTeamIds.includes(team.id))
                    }
                    disabled={!isChosen || alreadyPrivate}
                    onChange={(event) =>
                      onChange(withPrivate(choice, team.id, event.target.checked))
                    }
                  />
                  <span>{t('import.teams.privateHere')}</span>
                </label>
              </li>
            );
          })}
        </ul>
        <p className="settings-note">{t('import.teams.notListed')}</p>
      </section>

      <section className="settings-section">
        <div className="form__row form--wide">
          <label className="form__label" htmlFor={`${ids}-docs`}>
            {t('import.teams.docs')}
          </label>
          <select
            id={`${ids}-docs`}
            className="field"
            value={choice.workspaceDocumentsTeamId ?? ''}
            disabled={none}
            onChange={(event) =>
              onChange({ ...choice, workspaceDocumentsTeamId: event.target.value || null })
            }
          >
            <option value="">{t('import.teams.docs.none')}</option>
            {chosen.map((team) => (
              <option key={team.id} value={team.id}>
                {`${team.name} (${team.key})`}
              </option>
            ))}
          </select>
          <p className="form__hint">{t('import.teams.docs.hint')}</p>
        </div>
      </section>

      {none ? <p className="settings-note">{t('import.teams.choose')}</p> : null}
      <FailureNote failure={error} />
      <p className="settings-note">{t('import.teams.onlyReads')}</p>
      <div className="form__actions">
        <Button onClick={onBack} disabled={busy}>
          {t('import.back')}
        </Button>
        <Button variant="primary" disabled={none} loading={busy} onClick={onSubmit}>
          {busy ? t('import.teams.submit.busy') : t('import.teams.submit')}
        </Button>
      </div>
    </div>
  );
}
