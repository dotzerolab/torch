// The "new issue" dialog: a title, a description in Markdown, and the properties through the same pickers the issue
// panel uses. It only collects the draft; what happens next (queue it, show it as waiting, tell if the server refuses) is
// `createIssue`, so the issue appears in the list at once, offline too, and the dialog never waits for the server.
import { type IssueCreateInput, MAX_DESCRIPTION_LENGTH } from '@torch/shared/mutations/issue';
import type { TemplateDto, TemplateFields } from '@torch/shared/templates';
import { MAX_TEMPLATE_NAME_LENGTH } from '@torch/shared/templates';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '../design/components/Avatar.tsx';
import { Button } from '../design/components/Button.tsx';
import { Dialog } from '../design/components/Dialog.tsx';
import { Input } from '../design/components/Input.tsx';
import { Popover } from '../design/components/Popover.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { MarkdownEditor } from '../editor/MarkdownEditor.tsx';
import { useMilestones } from '../planning/useMilestones.ts';
import { templateErrorMessage } from '../templates/errors.ts';
import { TemplatePicker } from '../templates/TemplatePicker.tsx';
import { fieldsOfDraft, templateToDraft } from '../templates/template-draft.ts';
import type { CreateDefaults } from './create-store.ts';
import { estimateScaleOf, type TeamData } from './data.ts';
import { PickerBody, shortDay } from './IssueRow.tsx';
import { PriorityIcon, StateDot } from './icons.tsx';
import { cycleName } from './model/cycles.ts';
import { defaultStateOf, rowOfDraft } from './model/pending.ts';
import type { PickerKind } from './useListKeys.ts';

const MAX_TITLE = 255;

const PROPERTIES: { kind: PickerKind; label: string }[] = [
  { kind: 'state', label: 'picker.state' },
  { kind: 'priority', label: 'picker.priority' },
  { kind: 'assignee', label: 'picker.assignee' },
  { kind: 'labels', label: 'picker.labels' },
  { kind: 'due', label: 'picker.dueDate' },
  { kind: 'estimate', label: 'picker.estimate' },
  { kind: 'cycle', label: 'picker.cycle' },
  { kind: 'project', label: 'picker.project' },
  { kind: 'milestone', label: 'picker.milestone' },
];

/** What the dialog collects: an issue without its team, which the dialog is given. */
export type Draft = Omit<IssueCreateInput, 'teamId' | 'externalRef'>;

/** What goes to the server: the fields that were given, nothing else (a group's id is not "no state"). */
function toInput(teamId: string, draft: Draft): IssueCreateInput {
  const input: IssueCreateInput = { teamId, title: draft.title.trim() };
  if (draft.description?.trim()) input.description = draft.description;
  if (draft.stateId !== undefined) input.stateId = draft.stateId;
  if (draft.priority !== undefined) input.priority = draft.priority;
  if (draft.assigneeId !== undefined) input.assigneeId = draft.assigneeId;
  if (draft.labelIds?.length) input.labelIds = draft.labelIds;
  if (draft.dueDate !== undefined) input.dueDate = draft.dueDate;
  if (draft.estimate !== undefined) input.estimate = draft.estimate;
  if (draft.parentId !== undefined) input.parentId = draft.parentId;
  if (draft.cycleId !== undefined) input.cycleId = draft.cycleId;
  if (draft.projectId != null) {
    input.projectId = draft.projectId;
    if (draft.projectMilestoneId != null) input.projectMilestoneId = draft.projectMilestoneId;
  }
  return input;
}

export function CreateIssueDialog({
  team,
  data,
  meId,
  today,
  initial,
  parentIdentifier,
  templates = [],
  canManageTemplates = false,
  onSaveTemplate,
  mode = 'issue',
  templateName = '',
  onCreate,
  onClose,
}: {
  team: { id: string; workspaceId: string; key: string; name: string };
  data: TeamData;
  meId: string;
  today: string;
  initial: CreateDefaults;
  /** The identifier of the parent, when the dialog is opened from an issue ("Sub-issue of ENG-12"). */
  parentIdentifier?: string;
  /** The templates of the team: the dialog offers to start from one (nothing is offered when there are none). */
  templates?: readonly TemplateDto[];
  /** An owner or admin may keep the draft as a template of the team. */
  canManageTemplates?: boolean;
  /** Writes a template: its name and the fields of the draft. A refusal throws and the dialog says why. */
  onSaveTemplate?: (name: string, fields: TemplateFields) => Promise<void>;
  /** `template`: the dialog edits a template (its name and fields) and never creates an issue. */
  mode?: 'issue' | 'template';
  /** The name of the template being edited. */
  templateName?: string;
  /** Takes the draft; does not wait for the server. */
  onCreate: (input: IssueCreateInput) => void;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { teamId: _team, ...start } = initial;
  const [draft, setDraft] = useState<Draft>({ title: '', ...start });
  const [picker, setPicker] = useState<PickerKind | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const titleField = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const editing = mode === 'template';
  const [pickedTemplate, setPickedTemplate] = useState<string | null>(null);
  const [droppedFromTemplate, setDroppedFromTemplate] = useState(false);
  const [naming, setNaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(templateName);
  const [templateProblem, setTemplateProblem] = useState<string | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);

  // The row the pickers read their current value from: the draft as an issue that has no number yet.
  const row = useMemo(
    () =>
      rowOfDraft(
        { ...draft, teamId: team.id },
        'draft',
        { id: team.id, workspaceId: team.workspaceId },
        { meId, defaultStateId: defaultStateOf(data.states) },
        0,
      ),
    [draft, team.id, team.workspaceId, meId, data.states],
  );

  // A team without cycles has no cycle property.
  const estimates = estimateScaleOf(data, team.id) !== 'off';
  // A template holds no project; a new issue has the project controls once the projects are known, and a milestone once it
  // has a project.
  const properties = PROPERTIES.filter(
    ({ kind }) =>
      (kind !== 'cycle' || data.cycles !== undefined) &&
      (kind !== 'estimate' || estimates) &&
      (kind !== 'project' || (!editing && data.projects !== undefined)) &&
      (kind !== 'milestone' ||
        (!editing && data.projects !== undefined && draft.projectId != null)),
  );
  const { milestones } = useMilestones(
    team.workspaceId,
    data.projects ? (draft.projectId ?? null) : null,
  );

  // Focus lands on the title once the dialog is there (and again after "Create more").
  useEffect(() => {
    (editing ? nameField : titleField).current?.focus();
  }, [editing]);

  const update = (patch: Parameters<Parameters<typeof PickerBody>[0]['onUpdate']>[0]) =>
    setDraft((current) => {
      const next: Draft = { ...current };
      if (patch.stateId !== undefined) next.stateId = patch.stateId;
      if (patch.priority !== undefined) next.priority = patch.priority;
      if (patch.assigneeId !== undefined) next.assigneeId = patch.assigneeId;
      if (patch.estimate !== undefined) next.estimate = patch.estimate;
      if (patch.dueDate !== undefined) next.dueDate = patch.dueDate;
      if (patch.cycleId !== undefined) next.cycleId = patch.cycleId;
      if (patch.projectId !== undefined) {
        next.projectId = patch.projectId;
        // The milestone belongs to the project: another project starts without one, as the server does.
        if (patch.projectMilestoneId === undefined) delete next.projectMilestoneId;
      }
      if (patch.projectMilestoneId !== undefined)
        next.projectMilestoneId = patch.projectMilestoneId;
      if (patch.addLabelIds || patch.removeLabelIds) {
        const removed = new Set(patch.removeLabelIds ?? []);
        const kept = (current.labelIds ?? []).filter((id) => !removed.has(id));
        for (const id of patch.addLabelIds ?? []) if (!kept.includes(id)) kept.push(id);
        next.labelIds = kept;
      }
      return next;
    });

  // A template fills the draft with what it holds; text that was typed already stays, and what the team no longer has is
  // left out and said.
  const pickTemplate = (id: string | null) => {
    setPickedTemplate(id);
    const chosen = id === null ? undefined : templates.find((candidate) => candidate.id === id);
    if (!chosen) {
      setDroppedFromTemplate(false);
      return;
    }
    const result = templateToDraft(chosen.fields, {
      states: data.states,
      labels: data.labels,
      members: data.members,
      today,
      typed: { title: draft.title, description: draft.description ?? '' },
    });
    setDraft((current) => ({ ...current, ...result.draft }));
    setDroppedFromTemplate(result.dropped.length > 0);
  };

  const saveTemplate = async (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return setTemplateProblem(t('templates.name.required'));
    if (!onSaveTemplate || savingTemplate) return;
    setTemplateProblem(null);
    setSavingTemplate(true);
    try {
      await onSaveTemplate(trimmed, fieldsOfDraft(draft, today));
      onClose();
    } catch (failure) {
      setTemplateProblem(templateErrorMessage(locale, failure));
      setSavingTemplate(false);
    }
  };

  const submit = () => {
    if (editing) {
      void saveTemplate(nameDraft);
      return;
    }
    const title = draft.title.trim();
    if (!title) return setProblem(t('issues.create.titleRequired'));
    if (title.length > MAX_TITLE) return setProblem(t('issues.create.titleTooLong'));
    setProblem(null);
    onCreate(toInput(team.id, draft));
    if (more) {
      setDraft((current) => ({ ...current, title: '', description: undefined }));
      titleField.current?.focus();
    } else {
      onClose();
    }
  };

  const state = row ? data.statesById.get(row.issue.state_id) : undefined;
  const assignee = row?.issue.assignee_id ? data.membersById.get(row.issue.assignee_id) : undefined;
  const labels = (row?.labelIds ?? []).flatMap((id) => {
    const label = data.labelsById.get(id);
    return label ? [label] : [];
  });
  const propertyValue = (kind: PickerKind) => {
    const issue = row?.issue;
    switch (kind) {
      case 'state':
        return (
          <>
            <StateDot color={state?.color ?? 'var(--fg-subtle)'} />
            {state?.name ?? ''}
          </>
        );
      case 'priority':
        return (
          <>
            <PriorityIcon priority={issue?.priority ?? 0} />
            {t(`issue.priority.${issue?.priority ?? 0}`)}
          </>
        );
      case 'assignee':
        return assignee ? (
          <>
            <Avatar name={assignee.name} size="sm" />
            {assignee.name}
          </>
        ) : (
          t('picker.assignee.none')
        );
      case 'labels':
        return labels.length > 0
          ? labels.map((label) => label.name).join(', ')
          : t('issue.noLabels');
      case 'due':
        return issue?.due_date ? shortDay(locale, issue.due_date) : t('picker.date.clear');
      case 'estimate':
        return issue?.estimate == null ? t('picker.estimate.none') : String(issue.estimate);
      case 'cycle': {
        const cycle = issue?.cycle_id ? data.cyclesById?.get(issue.cycle_id) : undefined;
        return cycle ? cycleName(cycle, t) : t('picker.cycle.none');
      }
      case 'project': {
        const project = issue?.project_id ? data.projectsById?.get(issue.project_id) : undefined;
        return project ? project.name : t('filter.project.none');
      }
      case 'milestone': {
        const milestone = milestones.find(
          (candidate) => candidate.id === issue?.project_milestone_id,
        );
        return milestone ? milestone.name : t('filter.milestone.none');
      }
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        editing
          ? t('templates.edit.title', { team: team.name })
          : t('issues.create.titleIn', { team: team.name })
      }
      className="create-issue"
    >
      <form
        className="create-issue__form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            submit();
          }
        }}
      >
        {parentIdentifier ? (
          <p className="create-issue__parent">
            {t('issues.create.subIssueOf', { identifier: parentIdentifier })}
          </p>
        ) : null}
        {editing ? (
          <Input
            ref={nameField}
            aria-label={t('templates.name.label')}
            placeholder={t('templates.name.placeholder')}
            value={nameDraft}
            maxLength={MAX_TEMPLATE_NAME_LENGTH}
            onChange={(event) => {
              setNameDraft(event.target.value);
              if (templateProblem) setTemplateProblem(null);
            }}
          />
        ) : (
          <TemplatePicker
            templates={templates}
            selectedId={pickedTemplate}
            dropped={droppedFromTemplate}
            onPick={pickTemplate}
          />
        )}
        {editing && templateProblem ? (
          <p className="issues__error" role="alert">
            {templateProblem}
          </p>
        ) : null}
        <input
          ref={titleField}
          className="create-issue__title"
          aria-label={t('issues.create.titleLabel')}
          placeholder={t('issues.create.titlePlaceholder')}
          value={draft.title}
          maxLength={MAX_TITLE + 40}
          aria-invalid={problem ? true : undefined}
          onChange={(event) => {
            setDraft((current) => ({ ...current, title: event.target.value }));
            if (problem) setProblem(null);
          }}
        />
        {problem ? (
          <p className="issues__error" role="alert">
            {problem}
          </p>
        ) : null}
        <MarkdownEditor
          label={t('issues.create.descriptionLabel')}
          placeholder={t('issues.create.descriptionPlaceholder')}
          value={draft.description ?? ''}
          maxLength={MAX_DESCRIPTION_LENGTH}
          rows={5}
          workspaceId={team.workspaceId}
          teamId={team.id}
          onChange={(description) => setDraft((current) => ({ ...current, description }))}
        />
        <fieldset className="issue-panel__properties create-issue__properties">
          <legend>{t('issue.properties')}</legend>
          {properties.map(({ kind, label }) => (
            <Popover
              key={kind}
              open={picker === kind}
              onOpenChange={(open) => setPicker(open ? kind : null)}
              label={t(label)}
              trigger={
                <button
                  type="button"
                  className="issue-panel__property"
                  aria-label={t(label)}
                  data-kind={kind}
                >
                  <span className="issue-panel__property-name">{t(label)}</span>
                  <span className="issue-panel__property-value">{propertyValue(kind)}</span>
                </button>
              }
            >
              {row ? (
                <PickerBody
                  kind={kind}
                  row={row}
                  data={data}
                  meId={meId}
                  today={today}
                  onUpdate={update}
                  onClose={() => setPicker(null)}
                />
              ) : null}
            </Popover>
          ))}
        </fieldset>
        {!editing && canManageTemplates && onSaveTemplate && naming ? (
          <div className="create-issue__naming">
            <Input
              autoFocus
              aria-label={t('templates.name.label')}
              placeholder={t('templates.name.placeholder')}
              value={nameDraft}
              maxLength={MAX_TEMPLATE_NAME_LENGTH}
              onChange={(event) => {
                setNameDraft(event.target.value);
                if (templateProblem) setTemplateProblem(null);
              }}
              onKeyDown={(event) => {
                // Enter here names the template; it never creates the issue.
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.stopPropagation();
                void saveTemplate(nameDraft);
              }}
            />
            <Button
              type="button"
              variant="primary"
              loading={savingTemplate}
              onClick={() => void saveTemplate(nameDraft)}
            >
              {t('templates.saveSubmit')}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setNaming(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        ) : null}
        {!editing && naming && templateProblem ? (
          <p className="issues__error" role="alert">
            {templateProblem}
          </p>
        ) : null}
        <div className="create-issue__footer">
          {editing ? null : (
            <label className="create-issue__more">
              <input
                type="checkbox"
                checked={more}
                onChange={(event) => setMore(event.target.checked)}
              />
              {t('issues.create.more')}
            </label>
          )}
          {!editing && canManageTemplates && onSaveTemplate && !naming ? (
            <Button type="button" variant="ghost" onClick={() => setNaming(true)}>
              {t('templates.save')}
            </Button>
          ) : null}
          <Button type="button" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={editing && savingTemplate}>
            {editing ? t('templates.saveSubmit') : t('issues.create.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
