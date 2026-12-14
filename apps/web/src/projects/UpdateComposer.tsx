import { type FormEvent, useId, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { Textarea } from '../design/components/Textarea.tsx';
import { useT } from '../design/locale.tsx';
import { projectErrorKey } from '../planning/errors.ts';
import { editUpdate, postUpdate } from '../planning/projects-api.ts';
import {
  PROJECT_HEALTH_LIST,
  type ProjectHealth,
  type ProjectUpdateDto,
} from '../planning/types.ts';

/** The form of a status update: its health and what changed. It posts a new one, or saves the changes of one's own. */
export function UpdateComposer({
  workspaceId,
  projectId,
  editing,
  onDone,
  onCancel,
}: {
  workspaceId: string;
  projectId: string;
  /** An update of the person's own to change; without it the form posts a new one. */
  editing?: ProjectUpdateDto;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  const ids = useId();
  const [health, setHealth] = useState<ProjectHealth>(editing?.health ?? 'on_track');
  const [body, setBody] = useState(editing?.body ?? '');
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setRefusal(null);
    try {
      if (editing) {
        await editUpdate(workspaceId, editing.id, {
          ...(health === editing.health ? {} : { health }),
          ...(body === editing.body ? {} : { body }),
        });
      } else {
        await postUpdate(workspaceId, projectId, { health, body });
        setBody('');
      }
      onDone();
    } catch (failure) {
      setRefusal(t(projectErrorKey(failure)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="update-form" onSubmit={submit}>
      <label htmlFor={`${ids}-health`}>{t('projects.updates.health')}</label>
      <select
        id={`${ids}-health`}
        className="field"
        value={health}
        onChange={(event) => setHealth(event.target.value as ProjectHealth)}
      >
        {PROJECT_HEALTH_LIST.map((value) => (
          <option key={value} value={value}>
            {t(`projects.health.${value}`)}
          </option>
        ))}
      </select>
      <label htmlFor={`${ids}-body`}>{t('projects.updates.body')}</label>
      <Textarea
        id={`${ids}-body`}
        rows={4}
        maxLength={20_000}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) void submit(event);
        }}
      />
      {refusal ? (
        <p className="project-form__error" role="alert">
          {refusal}
        </p>
      ) : null}
      <div className="project-form__buttons">
        {onCancel ? <Button onClick={onCancel}>{t('common.cancel')}</Button> : null}
        <Button type="submit" variant="primary" loading={saving}>
          {editing ? t('projects.updates.save') : t('projects.updates.post')}
        </Button>
      </div>
    </form>
  );
}
