import { projectCreateInput } from '@torch/shared/planning/projects';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { Input } from '../design/components/Input.tsx';
import { useT } from '../design/locale.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { createProject } from '../planning/projects-api.ts';
import { PROJECT_STATUS_LIST, type ProjectDto, type ProjectStatus } from '../planning/types.ts';
import type { SyncedMember, SyncedTeam } from '../sync/collections.ts';
import { isPerson } from '../sync/members.ts';

type Errors = { name?: boolean; teams?: boolean; dates?: boolean };

/** The people who can lead a project: active people who are not guests. */
export const canLead = (member: SyncedMember): boolean =>
  isPerson(member) && member.deactivated_at === null && member.role !== 'guest';

export function CreateProjectDialog({
  workspaceId,
  teams,
  members,
  defaultTeamId,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  /** The teams the person sees (the only ones a project may be given to). */
  teams: readonly SyncedTeam[];
  members: readonly SyncedMember[];
  defaultTeamId?: string;
  onClose: () => void;
  onCreated: (project: ProjectDto) => void;
}) {
  const t = useT();
  const ids = useId();
  const [name, setName] = useState('');
  const [summary, setSummary] = useState('');
  const [teamIds, setTeamIds] = useState<string[]>(defaultTeamId ? [defaultTeamId] : []);
  const [leadId, setLeadId] = useState('');
  const [status, setStatus] = useState<ProjectStatus>('backlog');
  const [startDate, setStartDate] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const leaders = useMemo(
    () => members.filter(canLead).sort((a, b) => a.name.localeCompare(b.name)),
    [members],
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const input = {
      name: name.trim(),
      teamIds,
      ...(summary.trim() === '' ? {} : { summary: summary.trim() }),
      ...(leadId === '' ? {} : { leadId }),
      status,
      ...(startDate === '' ? {} : { startDate }),
      ...(targetDate === '' ? {} : { targetDate }),
    };
    const found: Errors = {};
    if (input.name === '') found.name = true;
    if (teamIds.length === 0) found.teams = true;
    if (startDate !== '' && targetDate !== '' && targetDate < startDate) found.dates = true;
    const parsed = projectCreateInput.safeParse(input);
    if (!parsed.success && Object.keys(found).length === 0) {
      // Anything the rules above did not name (a date that does not exist) is a problem with the dates or the name.
      const paths = parsed.error.issues.map((problem) => problem.path[0]);
      if (paths.includes('name')) found.name = true;
      else found.dates = true;
    }
    setErrors(found);
    setRefusal(null);
    if (Object.keys(found).length > 0 || !parsed.success) return;
    setSaving(true);
    try {
      const project = await createProject(workspaceId, parsed.data);
      onCreated(project);
      onClose();
    } catch (failure) {
      setRefusal(t(projectErrorKey(failure)));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={t('projects.create.title')}>
      <form className="project-form" onSubmit={submit} noValidate>
        <label htmlFor={`${ids}-name`}>{t('projects.create.name')}</label>
        <Input
          id={`${ids}-name`}
          autoFocus
          value={name}
          maxLength={120}
          invalid={errors.name}
          onChange={(event) => setName(event.target.value)}
        />
        {errors.name ? (
          <p className="project-form__error" role="alert">
            {t('projects.create.error.name')}
          </p>
        ) : null}

        <label htmlFor={`${ids}-summary`}>{t('projects.create.summary')}</label>
        <Input
          id={`${ids}-summary`}
          value={summary}
          maxLength={255}
          onChange={(event) => setSummary(event.target.value)}
        />

        <fieldset className="project-form__teams">
          <legend>{t('projects.create.teams')}</legend>
          {teams.map((team) => (
            <label key={team.id} className="project-form__check">
              <input
                type="checkbox"
                value={team.id}
                checked={teamIds.includes(team.id)}
                onChange={(event) =>
                  setTeamIds((current) =>
                    event.target.checked
                      ? [...current, team.id]
                      : current.filter((id) => id !== team.id),
                  )
                }
              />
              {team.name}
            </label>
          ))}
          <p className="project-form__hint">{t('projects.create.teamsHint')}</p>
          {errors.teams ? (
            <p className="project-form__error" role="alert">
              {t('projects.create.error.teams')}
            </p>
          ) : null}
        </fieldset>

        <label htmlFor={`${ids}-lead`}>{t('projects.create.lead')}</label>
        <select
          id={`${ids}-lead`}
          className="field"
          value={leadId}
          onChange={(event) => setLeadId(event.target.value)}
        >
          <option value="">{t('projects.create.leadNone')}</option>
          {leaders.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name}
            </option>
          ))}
        </select>

        <label htmlFor={`${ids}-status`}>{t('projects.create.status')}</label>
        <select
          id={`${ids}-status`}
          className="field"
          value={status}
          onChange={(event) => setStatus(event.target.value as ProjectStatus)}
        >
          {PROJECT_STATUS_LIST.map((value) => (
            <option key={value} value={value}>
              {t(`projects.status.${value}`)}
            </option>
          ))}
        </select>

        <div className="project-form__dates">
          <div>
            <label htmlFor={`${ids}-start`}>{t('projects.create.startDate')}</label>
            <Input
              id={`${ids}-start`}
              type="date"
              value={startDate}
              onChange={(event) => setStartDate(event.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${ids}-target`}>{t('projects.create.targetDate')}</label>
            <Input
              id={`${ids}-target`}
              type="date"
              value={targetDate}
              invalid={errors.dates}
              onChange={(event) => setTargetDate(event.target.value)}
            />
          </div>
        </div>
        {errors.dates ? (
          <p className="project-form__error" role="alert">
            {t('projects.create.error.dates')}
          </p>
        ) : null}

        {refusal ? (
          <p className="project-form__error" role="alert">
            {refusal}
          </p>
        ) : null}
        <div className="project-form__buttons">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" loading={saving}>
            {t('projects.create.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
