import { canDeleteProjectUpdate } from '@torch/shared/permissions';
import { useState } from 'react';
import { formatMoment } from '../comments/format.ts';
import { MarkdownContent } from '../comments/MarkdownContent.tsx';
import { useMembers } from '../comments/useMembers.ts';
import { Button } from '../design/components/Button.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { deleteUpdate } from '../planning/projects-api.ts';
import type { ProjectDto, ProjectUpdateDto } from '../planning/types.ts';
import { usePlanningActor } from '../planning/usePlanningActor.ts';
import { HealthDot } from './HealthDot.tsx';
import { UpdateComposer } from './UpdateComposer.tsx';

/** The updates of a project, newest first. A deleted one stays as a line that says so; its text is gone. */
export function UpdateFeed({
  workspaceId,
  project,
  updates,
  editable,
  onChanged,
}: {
  workspaceId: string;
  project: ProjectDto;
  updates: readonly ProjectUpdateDto[];
  /** The person may post and edit (not a guest, sees every team, the project is not archived). */
  editable: boolean;
  onChanged: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { nameOf } = useMembers(workspaceId);
  const { actor, accessOf } = usePlanningActor();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const teams = accessOf(project.teamIds);

  const remove = (id: string) => {
    setError(null);
    deleteUpdate(workspaceId, id).then(onChanged, (failure: unknown) =>
      setError(t(projectErrorKey(failure))),
    );
  };

  return (
    <div className="updates">
      {error ? (
        <p className="project-form__error" role="alert">
          {error}
        </p>
      ) : null}
      {updates.length === 0 ? (
        <p className="projects__note">{t('projects.updates.empty')}</p>
      ) : null}
      <ol className="updates__list">
        {updates.map((update) => {
          const deleted = update.deletedAt !== null;
          const own = update.authorId !== null && update.authorId === actor.memberId;
          const mayDelete =
            !deleted &&
            !project.archivedAt &&
            update.authorId !== null &&
            canDeleteProjectUpdate(actor, teams, { authorId: update.authorId });
          const mayEdit = !deleted && editable && own;
          return (
            <li key={update.id} className="update" data-testid={`update-${update.id}`}>
              <article>
                <header className="update__head">
                  <HealthDot health={update.health} showLabel />
                  <span className="update__by">
                    {t('projects.updates.by', {
                      name:
                        update.authorId === null
                          ? t('comments.workspaceMember')
                          : nameOf(update.authorId),
                      time: formatMoment(locale, update.createdAt),
                    })}
                  </span>
                  {update.editedAt && !deleted ? (
                    <span className="update__edited">{t('projects.updates.edited')}</span>
                  ) : null}
                  <span className="update__actions">
                    {mayEdit ? (
                      <Button size="sm" variant="ghost" onClick={() => setEditingId(update.id)}>
                        {t('projects.updates.edit')}
                      </Button>
                    ) : null}
                    {mayDelete ? (
                      <Button size="sm" variant="ghost" onClick={() => remove(update.id)}>
                        {t('projects.updates.delete')}
                      </Button>
                    ) : null}
                  </span>
                </header>
                {deleted ? (
                  <p className="projects__note">{t('projects.updates.deleted')}</p>
                ) : editingId === update.id ? (
                  <UpdateComposer
                    workspaceId={workspaceId}
                    projectId={project.id}
                    editing={update}
                    onCancel={() => setEditingId(null)}
                    onDone={() => {
                      setEditingId(null);
                      onChanged();
                    }}
                  />
                ) : (
                  <MarkdownContent source={update.body} />
                )}
              </article>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
