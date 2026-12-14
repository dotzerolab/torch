// One project: its facts and milestones, its updates, its issues and its documents. The person reads it through the teams
// they see; the controls that change it are there only for someone who may (not a guest, sees every team) and while the
// project is not archived. The address is `/projects/:id`, the section is `?tab=`.
import { type KeyboardEvent, useEffect, useRef } from 'react';
import { useMembers } from '../comments/useMembers.ts';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { Skeleton } from '../design/components/Skeleton.tsx';
import { useT } from '../design/locale.tsx';
import { navigate, useLocation } from '../navigation.ts';
import { AppLink } from '../planning/AppLink.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import {
  fetchMilestones,
  fetchProject,
  fetchUpdates,
  setProjectArchived,
} from '../planning/projects-api.ts';
import { projectsStore } from '../planning/projects-store.ts';
import { useRemote } from '../planning/useRemote.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import { HealthDot } from './HealthDot.tsx';
import { MilestoneList } from './MilestoneList.tsx';
import { ProjectDocuments } from './ProjectDocuments.tsx';
import { ProjectIssues } from './ProjectIssues.tsx';
import { ProjectOverview } from './ProjectOverview.tsx';
import { StatusBadge } from './StatusBadge.tsx';
import { UpdateComposer } from './UpdateComposer.tsx';
import { UpdateFeed } from './UpdateFeed.tsx';
import './projects.css';
import { useState } from 'react';

const TABS = ['overview', 'updates', 'issues', 'documents'] as const;
type Tab = (typeof TABS)[number];

export function ProjectScreen() {
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const t = useT();
  if (route.name !== 'project') return <EmptyState title={t('projects.detail.notFound')} />;
  return <ProjectDetail key={route.id} projectId={route.id} />;
}

function ProjectDetail({ projectId }: { projectId: string }) {
  const t = useT();
  const { workspace, teams } = useShell();
  const { pathname, search } = useLocation();
  const { members } = useMembers(workspace.id);
  const wanted = new URLSearchParams(search).get('tab');
  const tab: Tab = TABS.find((candidate) => candidate === wanted) ?? 'overview';
  const [error, setError] = useState<string | null>(null);
  const tabs = useRef<Record<string, HTMLButtonElement | null>>({});

  const project = useRemote(
    () => fetchProject(workspace.id, projectId),
    `project:${projectId}`,
    () => projectsStore.drop(workspace.id, projectId),
  );
  const milestones = useRemote(
    () => fetchMilestones(workspace.id, projectId),
    `milestones:${projectId}`,
  );
  const updates = useRemote(() => fetchUpdates(workspace.id, projectId), `updates:${projectId}`);
  const reloadProject = project.reload;
  const reloadMilestones = milestones.reload;
  const reloadUpdates = updates.reload;

  // What was read of the project also refreshes its row in the list.
  useEffect(() => {
    if (project.data) projectsStore.put(workspace.id, project.data);
  }, [project.data, workspace.id]);

  if (project.status === 'loading') {
    return (
      <div className="project" aria-busy="true">
        <span className="visually-hidden">{t('common.loading')}</span>
        <Skeleton />
      </div>
    );
  }
  const data = project.data;
  if (project.status === 'gone' || !data) {
    return (
      <div className="project">
        <p>
          <AppLink href="/projects">{t('projects.back')}</AppLink>
        </p>
        <EmptyState
          title={t(project.status === 'failed' ? 'projects.loadError' : 'projects.detail.notFound')}
        />
      </div>
    );
  }

  const archived = data.archivedAt !== null;
  // The server says whether this person may change the project; a guest never does, whatever it says.
  const mayChange = data.canEdit && workspace.role !== 'guest';
  const editable = mayChange && !archived;

  const choose = (next: Tab) => {
    if (next === tab) return;
    navigate(next === 'overview' ? pathname : `${pathname}?tab=${next}`, { replace: true });
  };
  const onTabKey = (event: KeyboardEvent) => {
    const at = TABS.indexOf(tab);
    const next =
      event.key === 'ArrowRight'
        ? TABS[(at + 1) % TABS.length]
        : event.key === 'ArrowLeft'
          ? TABS[(at + TABS.length - 1) % TABS.length]
          : event.key === 'Home'
            ? TABS[0]
            : event.key === 'End'
              ? TABS[TABS.length - 1]
              : undefined;
    if (!next) return;
    event.preventDefault();
    choose(next);
    tabs.current[next]?.focus();
  };

  const toggleArchive = () => {
    setError(null);
    setProjectArchived(workspace.id, data.id, !archived).then(
      () => void reloadProject(),
      (failure: unknown) => setError(t(projectErrorKey(failure))),
    );
  };
  const changed = () => {
    void reloadProject();
    void reloadUpdates();
  };

  return (
    <div className="project">
      <header className="project__head" data-testid="project-header">
        <AppLink href="/projects" className="project__back">
          {t('projects.back')}
        </AppLink>
        <h1 className="project__title">
          {data.icon ? <span aria-hidden="true">{data.icon} </span> : null}
          {data.name}
        </h1>
        <StatusBadge status={data.status} />
        <HealthDot health={data.health} showLabel />
        {mayChange ? (
          <Button size="sm" onClick={toggleArchive}>
            {archived ? t('projects.unarchive') : t('projects.archive')}
          </Button>
        ) : null}
      </header>
      {archived ? (
        <p className="project__banner" role="status">
          {t('projects.detail.archivedBanner')}
        </p>
      ) : !mayChange ? (
        <p className="project__note">{t('projects.detail.readOnly')}</p>
      ) : null}
      {project.status === 'failed' ? (
        <p className="projects__note">{t('projects.loadError')}</p>
      ) : null}
      {error ? (
        <p className="project-form__error" role="alert">
          {error}
        </p>
      ) : null}

      <div
        className="project__tabs"
        role="tablist"
        aria-label={t('projects.detail.tabs')}
        onKeyDown={onTabKey}
      >
        {TABS.map((id) => (
          <button
            key={id}
            ref={(element) => {
              tabs.current[id] = element;
            }}
            type="button"
            role="tab"
            id={`project-tab-${id}`}
            aria-selected={tab === id}
            aria-controls="project-panel"
            tabIndex={tab === id ? 0 : -1}
            className="project__tab"
            onClick={() => choose(id)}
          >
            {t(`projects.tab.${id}`)}
          </button>
        ))}
      </div>
      <div
        className="project__panel"
        role="tabpanel"
        id="project-panel"
        aria-labelledby={`project-tab-${tab}`}
      >
        {tab === 'overview' ? (
          <>
            <ProjectOverview
              workspaceId={workspace.id}
              project={data}
              teams={teams}
              members={members}
              editable={editable}
              onSaved={() => void reloadProject()}
            />
            <MilestoneList
              workspaceId={workspace.id}
              projectId={data.id}
              milestones={milestones.data ?? []}
              editable={editable}
              onChanged={() => void reloadMilestones()}
            />
          </>
        ) : null}
        {tab === 'updates' ? (
          <>
            {editable ? (
              <UpdateComposer workspaceId={workspace.id} projectId={data.id} onDone={changed} />
            ) : null}
            <UpdateFeed
              workspaceId={workspace.id}
              project={data}
              updates={updates.data ?? []}
              editable={editable}
              onChanged={changed}
            />
          </>
        ) : null}
        {tab === 'issues' ? <ProjectIssues project={data} /> : null}
        {tab === 'documents' ? <ProjectDocuments project={data} /> : null}
      </div>
    </div>
  );
}
