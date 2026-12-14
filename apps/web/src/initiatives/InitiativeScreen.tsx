// One initiative: its description and the projects the person sees in it, with their status and health. The owner of the
// initiative, an owner or an admin of the workspace may change it and fill it; everybody else reads. A guest is sent home.
import { canManageInitiative } from '@torch/shared/permissions';
import { initiativeUpdateInput } from '@torch/shared/planning/projects';
import { Plus, X } from 'lucide-react';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { MarkdownContent } from '../comments/MarkdownContent.tsx';
import { useMembers } from '../comments/useMembers.ts';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { IconButton } from '../design/components/IconButton.tsx';
import { Input } from '../design/components/Input.tsx';
import { Popover } from '../design/components/Popover.tsx';
import { Skeleton } from '../design/components/Skeleton.tsx';
import { Textarea } from '../design/components/Textarea.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { useLocation } from '../navigation.ts';
import { AppLink } from '../planning/AppLink.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { formatDay } from '../planning/format.ts';
import {
  fetchInitiative,
  setInitiativeArchived,
  setInitiativeProjects,
  updateInitiative,
} from '../planning/initiatives-api.ts';
import { type InitiativeDetailDto, PROJECT_STATUS_LIST } from '../planning/types.ts';
import { usePlanningActor } from '../planning/usePlanningActor.ts';
import { useProjects } from '../planning/useProjects.ts';
import { useRemote } from '../planning/useRemote.ts';
import { canLead } from '../projects/CreateProjectDialog.tsx';
import { HealthDot } from '../projects/HealthDot.tsx';
import { StatusBadge } from '../projects/StatusBadge.tsx';
import '../projects/projects.css';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import { ProjectPickerList } from './ProjectPickerList.tsx';
import { useGuestRedirect } from './useGuestRedirect.ts';

export function InitiativeScreen() {
  const t = useT();
  const guest = useGuestRedirect();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  if (guest) return <p className="issues__note" aria-busy="true" />;
  if (route.name !== 'initiative') return <EmptyState title={t('initiatives.notFound')} />;
  return <InitiativeDetail key={route.id} initiativeId={route.id} />;
}

function InitiativeDetail({ initiativeId }: { initiativeId: string }) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { workspace } = useShell();
  const { actor } = usePlanningActor();
  const { byId } = useMembers(workspace.id);
  const store = useProjects(workspace.id);
  const remote = useRemote(
    () => fetchInitiative(workspace.id, initiativeId),
    `initiative:${initiativeId}`,
  );
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = remote.data;

  if (remote.status === 'loading') {
    return (
      <div className="project" aria-busy="true">
        <span className="visually-hidden">{t('common.loading')}</span>
        <Skeleton />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="project">
        <p>
          <AppLink href="/initiatives">{t('initiatives.back')}</AppLink>
        </p>
        <EmptyState
          title={t(remote.status === 'failed' ? 'projects.loadError' : 'initiatives.notFound')}
        />
      </div>
    );
  }

  const archived = data.archivedAt !== null;
  const mayManage = canManageInitiative(actor, { ownerId: data.ownerId });
  const editable = mayManage && !archived;
  const owner = data.ownerId ? byId.get(data.ownerId) : undefined;
  const linked = new Set(data.projects.map((project) => project.id));
  const fail = (failure: unknown) => setError(t(projectErrorKey(failure)));
  const change = (projectIds: string[]) => {
    setError(null);
    setInitiativeProjects(workspace.id, data.id, projectIds).then(() => void remote.reload(), fail);
  };

  return (
    <div className="project">
      <header className="project__head" data-testid="initiative-header">
        <AppLink href="/initiatives" className="project__back">
          {t('initiatives.back')}
        </AppLink>
        <h1 className="project__title">{data.name}</h1>
        <span className="overview__fact">{owner ? owner.name : t('initiatives.noOwner')}</span>
        {data.targetDate ? (
          <span className="overview__fact">
            {t('initiatives.target', { date: formatDay(locale, data.targetDate) })}
          </span>
        ) : null}
        {mayManage ? (
          <Button
            size="sm"
            onClick={() => {
              setError(null);
              setInitiativeArchived(workspace.id, data.id, !archived).then(
                () => void remote.reload(),
                fail,
              );
            }}
          >
            {archived ? t('initiatives.unarchive') : t('initiatives.archive')}
          </Button>
        ) : null}
        {editable ? (
          <Button size="sm" onClick={() => setEditing(true)}>
            {t('initiatives.edit')}
          </Button>
        ) : null}
      </header>
      {archived ? (
        <p className="project__banner" role="status">
          {t('initiatives.archivedBanner')}
        </p>
      ) : !mayManage ? (
        <p className="project__note">{t('initiatives.readOnly')}</p>
      ) : null}
      {error ? (
        <p className="project-form__error" role="alert">
          {error}
        </p>
      ) : null}

      {editing && editable ? (
        <EditForm
          workspaceId={workspace.id}
          initiative={data}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void remote.reload();
          }}
        />
      ) : data.description ? (
        <MarkdownContent source={data.description} />
      ) : (
        <p className="projects__note">{t('initiatives.noDescription')}</p>
      )}

      <ul className="overview__facts" aria-label={t('initiatives.rollup')}>
        {PROJECT_STATUS_LIST.filter((status) => data.rollup.statusCounts[status] > 0).map(
          (status) => (
            <li key={status} className="overview__fact" data-status-count={status}>
              <StatusBadge status={status} /> {data.rollup.statusCounts[status]}
            </li>
          ),
        )}
      </ul>

      <section aria-labelledby="initiative-projects" className="milestones">
        <div className="project__head">
          <h2 id="initiative-projects" className="project-section__title">
            {t('initiatives.projects.title')}
          </h2>
          <span className="projects__count">
            {tn('initiatives.projectCount', data.projects.length)}
          </span>
          {editable ? (
            <Popover
              open={adding}
              onOpenChange={setAdding}
              label={t('initiatives.projects.add')}
              trigger={
                <Button size="sm">
                  <Plus size={14} aria-hidden="true" /> {t('initiatives.projects.add')}
                </Button>
              }
            >
              <ProjectPickerList
                projects={store.projects}
                linkedIds={linked}
                onClose={() => setAdding(false)}
                onPick={(project) => {
                  setAdding(false);
                  change([...data.projects.map((p) => p.id), project.id]);
                }}
              />
            </Popover>
          ) : null}
        </div>
        {data.projects.length === 0 ? (
          <p className="projects__note">{t('initiatives.projects.empty')}</p>
        ) : null}
        <ul className="milestones__list" aria-label={t('initiatives.projects.title')}>
          {data.projects.map((project) => (
            <li
              key={project.id}
              className="milestone"
              data-testid={`initiative-project-${project.id}`}
            >
              <AppLink href={`/projects/${project.id}`} className="project-row__link">
                {project.name}
              </AppLink>
              <StatusBadge status={project.status} />
              <HealthDot health={project.health} />
              {editable ? (
                <IconButton
                  label={t('initiatives.projects.remove', { name: project.name })}
                  icon={<X size={14} aria-hidden="true" />}
                  onClick={() =>
                    change(data.projects.filter((p) => p.id !== project.id).map((p) => p.id))
                  }
                />
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function EditForm({
  workspaceId,
  initiative,
  onCancel,
  onSaved,
}: {
  workspaceId: string;
  initiative: InitiativeDetailDto;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const ids = useId();
  const { members } = useMembers(workspaceId);
  const [name, setName] = useState(initiative.name);
  const [description, setDescription] = useState(initiative.description);
  const [ownerId, setOwnerId] = useState(initiative.ownerId ?? '');
  const [targetDate, setTargetDate] = useState(initiative.targetDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const owners = useMemo(
    () => members.filter((member) => canLead(member) || member.id === initiative.ownerId),
    [members, initiative.ownerId],
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const patch = {
      ...(name.trim() !== initiative.name ? { name: name.trim() } : {}),
      ...(description !== initiative.description ? { description } : {}),
      ...((ownerId || null) !== initiative.ownerId ? { ownerId: ownerId || null } : {}),
      ...((targetDate || null) !== initiative.targetDate ? { targetDate: targetDate || null } : {}),
    };
    if (Object.keys(patch).length === 0) return onCancel();
    const parsed = initiativeUpdateInput.safeParse(patch);
    if (!parsed.success) return setError(t('initiatives.create.error.name'));
    try {
      await updateInitiative(workspaceId, initiative.id, parsed.data);
      onSaved();
    } catch (failure) {
      setError(t(projectErrorKey(failure)));
    }
  };

  return (
    <form className="project-form" onSubmit={submit} noValidate>
      <label htmlFor={`${ids}-name`}>{t('initiatives.name')}</label>
      <Input
        id={`${ids}-name`}
        value={name}
        maxLength={120}
        onChange={(e) => setName(e.target.value)}
      />
      <label htmlFor={`${ids}-description`}>{t('initiatives.description')}</label>
      <Textarea
        id={`${ids}-description`}
        rows={5}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      <label htmlFor={`${ids}-owner`}>{t('initiatives.owner')}</label>
      <select
        id={`${ids}-owner`}
        className="field"
        value={ownerId}
        onChange={(e) => setOwnerId(e.target.value)}
      >
        <option value="">{t('initiatives.noOwner')}</option>
        {owners.map((member) => (
          <option key={member.id} value={member.id}>
            {member.name}
          </option>
        ))}
      </select>
      <label htmlFor={`${ids}-target`}>{t('initiatives.targetDate')}</label>
      <Input
        id={`${ids}-target`}
        type="date"
        value={targetDate}
        onChange={(e) => setTargetDate(e.target.value)}
      />
      {error ? (
        <p className="project-form__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="project-form__buttons">
        <Button onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary">
          {t('initiatives.save')}
        </Button>
      </div>
    </form>
  );
}
