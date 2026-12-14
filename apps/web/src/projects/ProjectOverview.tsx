import { projectUpdateInput } from '@torch/shared/planning/projects';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { MarkdownContent } from '../comments/MarkdownContent.tsx';
import { Avatar } from '../design/components/Avatar.tsx';
import { Button } from '../design/components/Button.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { MarkdownEditor } from '../editor/MarkdownEditor.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { formatDay } from '../planning/format.ts';
import { updateProject } from '../planning/projects-api.ts';
import { PROJECT_STATUS_LIST, type ProjectDto, type ProjectStatus } from '../planning/types.ts';
import type { SyncedMember, SyncedTeam } from '../sync/collections.ts';
import { canLead } from './CreateProjectDialog.tsx';
import { visibleTeams } from './ProjectRow.tsx';
import { StatusBadge } from './StatusBadge.tsx';

/** The facts of a project and its description; the form that changes them for a person who may. */
export function ProjectOverview({
  workspaceId,
  project,
  teams,
  members,
  editable,
  onSaved,
}: {
  workspaceId: string;
  project: ProjectDto;
  teams: readonly SyncedTeam[];
  members: readonly SyncedMember[];
  editable: boolean;
  onSaved: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const lead = members.find((member) => member.id === project.leadId);

  if (editing && editable) {
    return (
      <OverviewForm
        workspaceId={workspaceId}
        project={project}
        members={members}
        onCancel={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          onSaved();
        }}
      />
    );
  }
  const dates =
    project.startDate || project.targetDate
      ? t('projects.overview.dates', {
          start: project.startDate ? formatDay(locale, project.startDate) : '…',
          target: project.targetDate ? formatDay(locale, project.targetDate) : '…',
        })
      : t('projects.overview.noDates');
  return (
    <section className="overview" aria-label={t('projects.tab.overview')}>
      <div className="overview__facts">
        <StatusBadge status={project.status} />
        <span className="overview__fact">
          {lead ? (
            <>
              <Avatar name={lead.name} size="sm" /> {lead.name}
            </>
          ) : (
            t('projects.row.noLead')
          )}
        </span>
        <span className="overview__fact">{dates}</span>
        <span className="project-row__teams">
          {visibleTeams(project, teams).map((team) => (
            <span key={team.id} className="project-chip" title={team.name}>
              {team.key}
            </span>
          ))}
        </span>
        {editable ? (
          <Button size="sm" onClick={() => setEditing(true)}>
            {t('projects.overview.edit')}
          </Button>
        ) : null}
      </div>
      {project.summary ? <p className="overview__summary">{project.summary}</p> : null}
      {project.content ? (
        <MarkdownContent source={project.content} />
      ) : (
        <p className="projects__note">{t('projects.overview.noContent')}</p>
      )}
    </section>
  );
}

function OverviewForm({
  workspaceId,
  project,
  members,
  onCancel,
  onSaved,
}: {
  workspaceId: string;
  project: ProjectDto;
  members: readonly SyncedMember[];
  onCancel: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const ids = useId();
  const [name, setName] = useState(project.name);
  const [summary, setSummary] = useState(project.summary);
  const [content, setContent] = useState(project.content ?? '');
  const [status, setStatus] = useState<ProjectStatus>(project.status);
  const [leadId, setLeadId] = useState(project.leadId ?? '');
  const [startDate, setStartDate] = useState(project.startDate ?? '');
  const [targetDate, setTargetDate] = useState(project.targetDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const leaders = useMemo(
    () => members.filter((member) => canLead(member) || member.id === project.leadId),
    [members, project.leadId],
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const patch = {
      ...(name.trim() !== project.name ? { name: name.trim() } : {}),
      ...(summary !== project.summary ? { summary } : {}),
      ...(content !== (project.content ?? '') ? { content } : {}),
      ...(status !== project.status ? { status } : {}),
      ...((leadId || null) !== project.leadId ? { leadId: leadId || null } : {}),
      ...((startDate || null) !== project.startDate ? { startDate: startDate || null } : {}),
      ...((targetDate || null) !== project.targetDate ? { targetDate: targetDate || null } : {}),
    };
    if (Object.keys(patch).length === 0) return onCancel();
    const parsed = projectUpdateInput.safeParse(patch);
    const start = startDate || null;
    const target = targetDate || null;
    if (!parsed.success || (start && target && target < start)) {
      const dates =
        (start && target && target < start) ||
        parsed.error?.issues.some((i) => i.path[0] !== 'name');
      setError(t(dates ? 'projects.create.error.dates' : 'projects.create.error.name'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateProject(workspaceId, project.id, parsed.data);
      onSaved();
    } catch (failure) {
      setError(t(projectErrorKey(failure)));
      setSaving(false);
    }
  };

  return (
    <form className="project-form overview__form" onSubmit={submit} noValidate>
      <label htmlFor={`${ids}-name`}>{t('projects.create.name')}</label>
      <Input
        id={`${ids}-name`}
        value={name}
        maxLength={120}
        onChange={(e) => setName(e.target.value)}
      />
      <label htmlFor={`${ids}-summary`}>{t('projects.create.summary')}</label>
      <Input
        id={`${ids}-summary`}
        value={summary}
        maxLength={255}
        onChange={(e) => setSummary(e.target.value)}
      />
      <label htmlFor={`${ids}-status`}>{t('projects.create.status')}</label>
      <select
        id={`${ids}-status`}
        className="field"
        value={status}
        onChange={(e) => setStatus(e.target.value as ProjectStatus)}
      >
        {PROJECT_STATUS_LIST.map((value) => (
          <option key={value} value={value}>
            {t(`projects.status.${value}`)}
          </option>
        ))}
      </select>
      <label htmlFor={`${ids}-lead`}>{t('projects.create.lead')}</label>
      <select
        id={`${ids}-lead`}
        className="field"
        value={leadId}
        onChange={(e) => setLeadId(e.target.value)}
      >
        <option value="">{t('projects.create.leadNone')}</option>
        {leaders.map((member) => (
          <option key={member.id} value={member.id}>
            {member.name}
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
            onChange={(e) => setStartDate(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor={`${ids}-target`}>{t('projects.create.targetDate')}</label>
          <Input
            id={`${ids}-target`}
            type="date"
            value={targetDate}
            onChange={(e) => setTargetDate(e.target.value)}
          />
        </div>
      </div>
      <MarkdownEditor
        id={`${ids}-content`}
        label={t('projects.overview.content')}
        value={content}
        onChange={setContent}
        maxLength={100_000}
        workspaceId={workspaceId}
        teamId={null}
        rows={10}
      />
      {error ? (
        <p className="project-form__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="project-form__buttons">
        <Button onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" loading={saving}>
          {t('projects.overview.save')}
        </Button>
      </div>
    </form>
  );
}
