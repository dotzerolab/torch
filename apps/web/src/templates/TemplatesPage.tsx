// `/settings/templates`: the issue templates of each team, for owners and admins. A template is made from the new issue
// dialog ("Save as template"); here it is edited (the same dialog, in template mode) or deleted after a question. Writes
// need a connection, so offline the list stays and the buttons are off.
import type { TemplateDto } from '@torch/shared/templates';
import { useState } from 'react';
import { useOnline } from '../attachments/useOnline.ts';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { useToast } from '../design/components/Toast.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { CreateIssueDialog } from '../issues/CreateIssueDialog.tsx';
import { useTeamData } from '../issues/data.ts';
import { localDay } from '../issues/model/day.ts';
import { canSeeTemplateSettings } from '../settings/access.ts';
import { NoAccess } from '../settings/NoAccess.tsx';
import { useTeams } from '../shell/useTeams.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { templateErrorMessage } from './errors.ts';
import { templateToDraft } from './template-draft.ts';
import { useTemplates } from './useTemplates.ts';

/** The fields a template holds, named: "Title, Description, Priority". */
function summaryOf(template: TemplateDto, t: (key: string) => string): string {
  const { fields } = template;
  const named: [boolean, string][] = [
    [fields.title !== undefined, 'issues.create.titleLabel'],
    [fields.description !== undefined, 'issue.description'],
    [fields.stateId !== undefined, 'picker.state'],
    [fields.priority !== undefined, 'picker.priority'],
    [fields.estimate !== undefined, 'picker.estimate'],
    [fields.assigneeId !== undefined, 'picker.assignee'],
    [(fields.labelIds?.length ?? 0) > 0, 'picker.labels'],
    [fields.dueInDays !== undefined, 'picker.dueDate'],
  ];
  const parts = named.filter(([present]) => present).map(([, key]) => t(key));
  return parts.length > 0 ? parts.join(', ') : t('templates.page.empty.fields');
}

/** The dialog of the new issue, opened on a template: its name and the fields it holds, checked against the team now. */
function EditTemplate({
  workspace,
  team,
  template,
  onSave,
  onClose,
}: {
  workspace: SessionWorkspace;
  team: SyncedTeam;
  template: TemplateDto;
  onSave: (name: string, fields: TemplateDto['fields']) => Promise<void>;
  onClose: () => void;
}) {
  const data = useTeamData(workspace.id, team.id);
  const today = localDay();
  if (!data.statesReady) return null;
  const { draft } = templateToDraft(template.fields, {
    states: data.states,
    labels: data.labels,
    members: data.members,
    today,
  });
  return (
    <CreateIssueDialog
      mode="template"
      team={{ id: team.id, workspaceId: workspace.id, key: team.key, name: team.name }}
      data={data}
      meId={workspace.memberId}
      today={today}
      initial={draft}
      templateName={template.name}
      onSaveTemplate={onSave}
      onCreate={() => {}}
      onClose={onClose}
    />
  );
}

function TeamTemplates({
  workspace,
  team,
  online,
}: {
  workspace: SessionWorkspace;
  team: SyncedTeam;
  online: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const toast = useToast();
  const { templates, ready, failed, update, remove } = useTemplates(workspace.id, team.id);
  const [editing, setEditing] = useState<TemplateDto | null>(null);
  const [deleting, setDeleting] = useState<TemplateDto | null>(null);

  async function confirmDelete(template: TemplateDto) {
    setDeleting(null);
    try {
      await remove(template.id);
    } catch (failure) {
      toast.show({ message: templateErrorMessage(locale, failure), tone: 'error' });
    }
  }

  return (
    <section className="settings-section" data-testid={`templates-team-${team.key}`}>
      <h3 className="settings-section__title">
        {team.name} <span className="team-list__key">{team.key}</span>
      </h3>
      {!ready ? (
        <p className="settings-note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : templates.length === 0 ? (
        <p className="settings-note">
          {failed ? t('templates.page.loadFailed') : t('templates.page.empty')}
        </p>
      ) : (
        <ul className="team-list">
          {templates.map((template) => (
            <li
              key={template.id}
              className="team-list__row"
              data-testid={`template-${template.id}`}
            >
              <span className="team-list__name">{template.name}</span>
              <span className="form__hint">{summaryOf(template, t)}</span>
              <span className="team-list__actions">
                <Button size="sm" disabled={!online} onClick={() => setEditing(template)}>
                  {t('templates.page.edit')}
                </Button>
                <Button size="sm" disabled={!online} onClick={() => setDeleting(template)}>
                  {t('templates.page.delete')}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <EditTemplate
          workspace={workspace}
          team={team}
          template={editing}
          onSave={async (name, fields) => {
            await update(editing.id, { name, fields });
          }}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {deleting ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          title={t('templates.page.deleteTitle')}
          description={t('templates.page.deleteBody', { name: deleting.name })}
        >
          <div className="form__actions">
            <Button onClick={() => setDeleting(null)}>{t('common.cancel')}</Button>
            <Button variant="primary" onClick={() => void confirmDelete(deleting)}>
              {t('templates.page.deleteConfirm')}
            </Button>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}

export function TemplatesPage({ workspace }: { workspace: SessionWorkspace }) {
  const t = useT();
  const online = useOnline();
  const { teams } = useTeams(workspace.id);
  if (!canSeeTemplateSettings(workspace)) return <NoAccess />;
  return (
    <div className="settings-page" data-testid="templates-page">
      <h2 className="settings-page__title">{t('templates.page.title')}</h2>
      <p className="form__hint">{t('templates.page.intro')}</p>
      {online ? null : (
        <p className="settings-note" role="status">
          {t('templates.page.offline')}
        </p>
      )}
      {teams.map((team) => (
        <TeamTemplates key={team.id} workspace={workspace} team={team} online={online} />
      ))}
    </div>
  );
}
