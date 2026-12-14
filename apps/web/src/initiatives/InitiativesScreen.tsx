// The initiatives of the workspace. They are for everybody but a guest; owners and admins create them. An initiative counts
// the projects the person sees, and the server counts them, so what shows here never adds up a project that is hidden.
import { canCreateInitiative } from '@torch/shared/permissions';
import { initiativeCreateInput } from '@torch/shared/planning/projects';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { useMembers } from '../comments/useMembers.ts';
import { Avatar } from '../design/components/Avatar.tsx';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { EmptyState } from '../design/components/EmptyState.tsx';
import { Input } from '../design/components/Input.tsx';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { navigate } from '../navigation.ts';
import { AppLink } from '../planning/AppLink.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { formatDay } from '../planning/format.ts';
import { createInitiative, fetchInitiatives } from '../planning/initiatives-api.ts';
import type { InitiativeDto } from '../planning/types.ts';
import { usePlanningActor } from '../planning/usePlanningActor.ts';
import { useRemote } from '../planning/useRemote.ts';
import { canLead } from '../projects/CreateProjectDialog.tsx';
import '../projects/projects.css';
import { useShell } from '../shell/ShellContext.ts';
import { useGuestRedirect } from './useGuestRedirect.ts';

export function InitiativesScreen() {
  const guest = useGuestRedirect();
  if (guest) return <p className="issues__note" aria-busy="true" />;
  return <InitiativeList />;
}

function InitiativeList() {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const { workspace } = useShell();
  const { actor } = usePlanningActor();
  const { members, byId } = useMembers(workspace.id);
  const remote = useRemote(() => fetchInitiatives(workspace.id), `initiatives:${workspace.id}`);
  const [creating, setCreating] = useState(false);
  const initiatives = remote.data ?? [];

  return (
    <section className="projects" aria-labelledby="initiatives-title">
      <header className="projects__head">
        <h1 id="initiatives-title" className="projects__title">
          {t('initiatives.title')}
        </h1>
        <p className="projects__count">{tn('initiatives.count', initiatives.length)}</p>
        {canCreateInitiative(actor) ? (
          <Button variant="primary" onClick={() => setCreating(true)}>
            {t('initiatives.new')}
          </Button>
        ) : null}
      </header>
      {remote.status === 'failed' ? (
        <p className="projects__note">{t('projects.loadError')}</p>
      ) : null}
      {remote.status === 'loading' ? (
        <p className="projects__note" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : initiatives.length === 0 ? (
        <EmptyState
          title={t('initiatives.empty')}
          description={t('initiatives.empty.description')}
        />
      ) : (
        <ul className="projects__list">
          {initiatives.map((initiative) => {
            const owner = initiative.ownerId ? byId.get(initiative.ownerId) : undefined;
            const percent = Math.round(initiative.rollup.averageProgress * 100);
            return (
              <li
                key={initiative.id}
                className="initiative-row"
                data-testid={`initiative-row-${initiative.id}`}
              >
                <AppLink href={`/initiatives/${initiative.id}`} className="project-row__link">
                  {initiative.name}
                </AppLink>
                <span className="project-row__lead">
                  {owner ? <Avatar name={owner.name} size="sm" /> : t('initiatives.noOwner')}
                </span>
                <span className="project-row__target">
                  {initiative.targetDate
                    ? t('initiatives.target', { date: formatDay(locale, initiative.targetDate) })
                    : ''}
                </span>
                <span className="project-row__target">
                  {tn('initiatives.projectCount', initiative.rollup.projectCount)}
                </span>
                <span className="project-row__progress">
                  <span
                    className="progress"
                    role="img"
                    aria-label={t('initiatives.progress', { percent: String(percent) })}
                  >
                    <span className="progress__bar" style={{ width: `${percent}%` }} />
                  </span>
                  <span className="project-row__percent">
                    {t('initiatives.progress', { percent: String(percent) })}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {creating ? (
        <CreateInitiativeDialog
          workspaceId={workspace.id}
          owners={members.filter(canLead)}
          onClose={() => setCreating(false)}
          onCreated={(initiative: InitiativeDto) => navigate(`/initiatives/${initiative.id}`)}
        />
      ) : null}
    </section>
  );
}

function CreateInitiativeDialog({
  workspaceId,
  owners,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  owners: ReturnType<typeof useMembers>['members'];
  onClose: () => void;
  onCreated: (initiative: InitiativeDto) => void;
}) {
  const t = useT();
  const ids = useId();
  const [name, setName] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const sorted = useMemo(() => [...owners].sort((a, b) => a.name.localeCompare(b.name)), [owners]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const parsed = initiativeCreateInput.safeParse({
      name: name.trim(),
      ...(ownerId === '' ? {} : { ownerId }),
      ...(targetDate === '' ? {} : { targetDate }),
    });
    if (!parsed.success) {
      setError(t('initiatives.create.error.name'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const initiative = await createInitiative(workspaceId, parsed.data);
      onCreated(initiative);
      onClose();
    } catch (failure) {
      setError(t(projectErrorKey(failure)));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={t('initiatives.create.title')}>
      <form className="project-form" onSubmit={submit} noValidate>
        <label htmlFor={`${ids}-name`}>{t('initiatives.name')}</label>
        <Input
          id={`${ids}-name`}
          autoFocus
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
        />
        <label htmlFor={`${ids}-owner`}>{t('initiatives.owner')}</label>
        <select
          id={`${ids}-owner`}
          className="field"
          value={ownerId}
          onChange={(e) => setOwnerId(e.target.value)}
        >
          <option value="">{t('initiatives.noOwner')}</option>
          {sorted.map((member) => (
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
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" loading={saving}>
            {t('initiatives.create.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
