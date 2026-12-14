// The projects the person sees: a list with filters that live in the address, and the dialog that creates one. A project
// is seen through the teams the person sees, so the chips and the counts here are already limited to those.
import { useMemo, useState } from 'react';
import { useMembers } from '../comments/useMembers.ts';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { useShortcut } from '../keys/useShortcut.ts';
import { navigate, useLocation } from '../navigation.ts';
import { PROJECT_STATUS_LIST, type ProjectStatus } from '../planning/types.ts';
import { useProjects } from '../planning/useProjects.ts';
import { useShell } from '../shell/ShellContext.ts';
import { isPerson } from '../sync/members.ts';
import { CreateProjectDialog, canLead } from './CreateProjectDialog.tsx';
import { ProjectRow } from './ProjectRow.tsx';
import './projects.css';

type Filters = {
  status: ProjectStatus | '';
  team: string;
  lead: string;
  q: string;
  archived: boolean;
};

const NO_LEAD = 'none';

function readFilters(search: string): Filters {
  const params = new URLSearchParams(search);
  const status = params.get('status');
  return {
    status: PROJECT_STATUS_LIST.find((value) => value === status) ?? '',
    team: params.get('team') ?? '',
    lead: params.get('lead') ?? '',
    q: params.get('q') ?? '',
    archived: params.get('archived') === '1',
  };
}

function writeFilters(pathname: string, filters: Filters) {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.team) params.set('team', filters.team);
  if (filters.lead) params.set('lead', filters.lead);
  if (filters.q) params.set('q', filters.q);
  if (filters.archived) params.set('archived', '1');
  const query = params.toString();
  navigate(query === '' ? pathname : `${pathname}?${query}`, { replace: true });
}

export function ProjectsScreen() {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { workspace, teams } = useShell();
  const { pathname, search } = useLocation();
  const projects = useProjects(workspace.id);
  const { members, byId } = useMembers(workspace.id);
  const [creating, setCreating] = useState(false);
  const filters = useMemo(() => readFilters(search), [search]);
  const canCreate = workspace.role !== 'guest' && teams.length > 0;

  useShortcut(
    { id: 'projects.create', keys: 'c', labelKey: 'shortcuts.projects.create', scope: 'projects' },
    () => setCreating(true),
    { enabled: canCreate && !creating },
  );

  const team = teams.find((candidate) => candidate.key === filters.team);
  const needle = filters.q.trim().toLocaleLowerCase(locale);
  const shown = useMemo(
    () =>
      projects.projects.filter((project) => {
        if (project.archivedAt !== null && !filters.archived) return false;
        if (filters.status && project.status !== filters.status) return false;
        if (filters.team && (!team || !project.teamIds.includes(team.id))) return false;
        if (
          filters.lead === NO_LEAD
            ? project.leadId !== null
            : filters.lead && project.leadId !== filters.lead
        )
          return false;
        return needle === '' || project.name.toLocaleLowerCase(locale).includes(needle);
      }),
    [projects.projects, filters, team, needle, locale],
  );
  // Who can be picked as a lead to filter by: the people who lead a project the list holds.
  const leads = useMemo(() => {
    const leading = new Set(projects.projects.map((project) => project.leadId));
    return members.filter(
      (member) => isPerson(member) && (leading.has(member.id) || canLead(member)),
    );
  }, [members, projects.projects]);
  const filtered = filters.status || filters.team || filters.lead || filters.q || filters.archived;
  const set = (patch: Partial<Filters>) => writeFilters(pathname, { ...filters, ...patch });

  return (
    <section className="projects" aria-labelledby="projects-title">
      <header className="projects__head">
        <h1 id="projects-title" className="projects__title">
          {t('projects.title')}
        </h1>
        <p className="projects__count">{tn('projects.count', shown.length)}</p>
        {canCreate ? (
          <Button variant="primary" onClick={() => setCreating(true)}>
            {t('projects.new')}
          </Button>
        ) : null}
      </header>

      <fieldset className="projects__filters">
        <legend className="visually-hidden">{t('projects.filter.region')}</legend>
        <select
          className="field"
          aria-label={t('projects.filter.status')}
          value={filters.status}
          onChange={(event) => set({ status: event.target.value as Filters['status'] })}
        >
          <option value="">{t('projects.filter.statusAny')}</option>
          {PROJECT_STATUS_LIST.map((value) => (
            <option key={value} value={value}>
              {t(`projects.status.${value}`)}
            </option>
          ))}
        </select>
        <select
          className="field"
          aria-label={t('projects.filter.team')}
          value={filters.team}
          onChange={(event) => set({ team: event.target.value })}
        >
          <option value="">{t('projects.filter.teamAny')}</option>
          {teams.map((candidate) => (
            <option key={candidate.id} value={candidate.key}>
              {candidate.key}
            </option>
          ))}
        </select>
        <select
          className="field"
          aria-label={t('projects.filter.lead')}
          value={filters.lead}
          onChange={(event) => set({ lead: event.target.value })}
        >
          <option value="">{t('projects.filter.leadAny')}</option>
          <option value={NO_LEAD}>{t('projects.filter.leadNone')}</option>
          {leads.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name}
            </option>
          ))}
        </select>
        <Input
          type="search"
          aria-label={t('projects.filter.text')}
          placeholder={t('projects.filter.text')}
          value={filters.q}
          onChange={(event) => set({ q: event.target.value })}
        />
        <label className="projects__archived">
          <input
            type="checkbox"
            checked={filters.archived}
            onChange={(event) => set({ archived: event.target.checked })}
          />
          {t('projects.filter.archived')}
        </label>
        {filtered ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              writeFilters(pathname, { status: '', team: '', lead: '', q: '', archived: false })
            }
          >
            {t('projects.filter.clear')}
          </Button>
        ) : null}
      </fieldset>

      {projects.failed ? (
        <p className="projects__note" role="status">
          {t('projects.loadError')}
        </p>
      ) : null}

      {!projects.ready ? (
        <p className="projects__note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : shown.length === 0 ? (
        filtered ? (
          <EmptyState title={t('projects.emptyFiltered')} />
        ) : (
          <EmptyState
            title={t('projects.empty.title')}
            description={
              workspace.role === 'guest'
                ? t('projects.empty.guest')
                : t('projects.empty.description')
            }
          />
        )
      ) : (
        <ul className="projects__list">
          {shown.map((project) => (
            <ProjectRow
              key={project.id}
              project={project}
              teams={teams}
              lead={project.leadId ? byId.get(project.leadId) : undefined}
            />
          ))}
        </ul>
      )}

      {creating ? (
        <CreateProjectDialog
          workspaceId={workspace.id}
          teams={teams}
          members={members}
          {...(team ? { defaultTeamId: team.id } : {})}
          onClose={() => setCreating(false)}
          onCreated={(project) => navigate(`/projects/${project.id}`)}
        />
      ) : null}
    </section>
  );
}
