// The documents attached to a project. A document keeps belonging to its team, so a person sees only those of teams they
// see; one that opens is the same document screen the team has. A new one asks for the team, among the project's teams the
// person sees.
import { Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { formatMoment } from '../comments/format.ts';
import { useMembers } from '../comments/useMembers.ts';
import { Badge } from '../design/components/Badge.tsx';
import { Button } from '../design/components/Button.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { Skeleton } from '../design/components/Skeleton.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { DocumentScreen } from '../documents/DocumentScreen.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import {
  createProjectDocument,
  fetchProjectDocuments,
  type ProjectDocumentDto,
} from '../planning/projects-api.ts';
import type { ProjectDto } from '../planning/types.ts';
import { useRemote } from '../planning/useRemote.ts';
import { useShell } from '../shell/ShellContext.ts';
import '../documents/documents.css';

export function ProjectDocuments({ project }: { project: ProjectDto }) {
  const t = useT();
  const locale = useLocale();
  const { workspace, teams } = useShell();
  const { nameOf } = useMembers(workspace.id);
  const remote = useRemote(
    () => fetchProjectDocuments(workspace.id, project.id),
    `documents:${project.id}`,
  );
  const [open, setOpen] = useState<{ id: string; teamId: string } | null>(null);
  const projectTeams = useMemo(
    () => teams.filter((team) => project.teamIds.includes(team.id)),
    [teams, project.teamIds],
  );
  const [teamId, setTeamId] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = projectTeams.find((team) => team.id === teamId) ?? projectTeams[0];
  const known = new Set(teams.map((team) => team.id));
  // The list is limited by the server; the screen drops a team it does not know as well.
  const documents: ProjectDocumentDto[] = (remote.data ?? []).filter((document) =>
    known.has(document.teamId),
  );
  const mayCreate = workspace.role !== 'guest' && !project.archivedAt && chosen !== undefined;

  if (open) {
    const team = teams.find((candidate) => candidate.id === open.teamId);
    if (team) {
      return (
        <DocumentScreen
          workspaceId={workspace.id}
          team={team}
          documentId={open.id}
          onBack={() => {
            setOpen(null);
            void remote.reload();
          }}
        />
      );
    }
  }

  const create = () => {
    if (!chosen) return;
    setError(null);
    setCreating(true);
    createProjectDocument(workspace.id, chosen.id, {
      title: t('documents.untitled'),
      projectId: project.id,
    }).then(
      (id) => {
        setCreating(false);
        setOpen({ id, teamId: chosen.id });
      },
      (failure: unknown) => {
        setCreating(false);
        setError(t(projectErrorKey(failure)));
      },
    );
  };

  return (
    <section className="documents" aria-label={t('projects.documents.title')}>
      <header className="documents__head">
        <h2 className="documents__title">{t('projects.documents.title')}</h2>
        {mayCreate ? (
          <>
            <select
              className="field"
              aria-label={t('projects.documents.team')}
              value={chosen?.id ?? ''}
              onChange={(event) => setTeamId(event.target.value)}
            >
              {projectTeams.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.key}
                </option>
              ))}
            </select>
            <Button size="sm" variant="primary" loading={creating} onClick={create}>
              <Plus size={14} aria-hidden="true" /> {t('projects.documents.new')}
            </Button>
          </>
        ) : null}
      </header>
      {error ? (
        <p className="documents__error" role="alert">
          {error}
        </p>
      ) : null}
      {remote.status === 'loading' ? (
        <div aria-busy="true">
          <span className="visually-hidden">{t('common.loading')}</span>
          <Skeleton />
        </div>
      ) : documents.length === 0 ? (
        <EmptyState title={t('projects.documents.empty')} />
      ) : (
        <ul className="documents__list">
          {documents.map((document) => (
            <li key={document.id}>
              <button
                type="button"
                className="documents__row"
                data-testid={`document-${document.id}`}
                onClick={() => setOpen({ id: document.id, teamId: document.teamId })}
              >
                <span className="documents__name">{document.title}</span>
                <span className="project-chip">
                  {teams.find((team) => team.id === document.teamId)?.key}
                </span>
                {document.archivedAt ? <Badge>{t('documents.archivedBadge')}</Badge> : null}
                <span className="documents__meta">
                  {t('documents.updated', {
                    time: formatMoment(locale, document.updatedAt),
                    name: nameOf(document.updatedBy),
                  })}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
