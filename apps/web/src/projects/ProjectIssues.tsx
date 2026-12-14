// The issues of a project, in the same list and board as a team's (`IssuesView`), across the teams the person sees. Opening
// one goes to its page. Changes go to the server one call each; the list is read again after them.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import { GROUPS } from '@torch/shared/views';
import { useCallback, useMemo, useState } from 'react';
import { useLocale, useT } from '../design/locale.tsx';
import { mutationErrorMessage } from '../errors.ts';
import { IssuesView } from '../issues/IssuesView.tsx';
import { localDay } from '../issues/model/day.ts';
import type { IssueRow } from '../issues/model/engine.ts';
import { useViewState } from '../issues/useViewState.ts';
import { navigate } from '../navigation.ts';
import { patchIssue } from '../planning/projects-api.ts';
import type { ProjectDto } from '../planning/types.ts';
import { useShell } from '../shell/ShellContext.ts';
import { useProjectIssues } from './useProjectIssues.ts';

/** The project itself is the filter here, so a list grouped by project would have one group. */
const PROJECT_GROUPS = GROUPS.filter((group) => group !== 'project');

export function ProjectIssues({ project }: { project: ProjectDto }) {
  const t = useT();
  const locale = useLocale();
  const { workspace, teams } = useShell();
  const view = useViewState(`project:${project.id}`);
  const { remote, rows, data, names, ready } = useProjectIssues(workspace.id, project, teams);
  const today = useMemo(() => localDay(), []);
  const [error, setError] = useState<string | null>(null);

  const update = useCallback(
    (row: IssueRow, patch: IssueUpdateInput) => {
      setError(null);
      patchIssue(workspace.id, row.issue.id, patch).then(
        () => void remote.reload(),
        (failure: unknown) => setError(mutationErrorMessage(locale, failure, 'issue')),
      );
    },
    [workspace.id, remote.reload, locale],
  );
  const open = useCallback((row: IssueRow) => {
    if (row.identifier) navigate(`/issues/${row.identifier}`);
  }, []);

  if (!ready || !data.statesReady) {
    return (
      <p className="issues__note" aria-busy="true">
        {t('workspace.loading')}
      </p>
    );
  }
  return (
    <section className="project-issues" aria-label={t('projects.issues.region')}>
      <IssuesView
        rows={rows}
        data={data}
        meId={workspace.memberId}
        today={today}
        teamKey=""
        teamName={project.name}
        names={names}
        groups={PROJECT_GROUPS}
        view={view}
        error={error}
        emptyText={t('projects.issues.empty')}
        onOpen={open}
        onRename={(row, title) => update(row, { title })}
        onUpdate={update}
      />
    </section>
  );
}
