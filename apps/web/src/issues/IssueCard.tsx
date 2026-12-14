// One card of the board. Memoised like a row: a change to one issue renders that card only.
import * as RadixPopover from '@radix-ui/react-popover';
import type { PropertyId } from '@torch/shared/views';
import { memo } from 'react';
import { Avatar } from '../design/components/Avatar.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { useRowDnd } from './DragLayer.tsx';
import type { TeamData } from './data.ts';
import {
  Cell,
  LabelsCell,
  PickerBody,
  type RowHandlers,
  shortDay,
  TitleCell,
} from './IssueRow.tsx';
import { PriorityIcon } from './icons.tsx';
import { cycleName } from './model/cycles.ts';
import type { IssueRow as Row } from './model/engine.ts';
import type { PickerKind } from './useListKeys.ts';

/** How many label chips a card shows before "+n". */
const MAX_CHIPS = 2;

export const IssueCard = memo(function IssueCard({
  row,
  data,
  properties,
  teamKey,
  meId,
  today,
  selected,
  active,
  renaming,
  picker,
  handlers,
  setElement,
  dragEnabled = false,
  reorderable = true,
  editable = true,
}: {
  row: Row;
  data: TeamData;
  properties: readonly PropertyId[];
  teamKey: string;
  meId: string;
  today: string;
  selected: boolean;
  active: boolean;
  renaming: boolean;
  picker: PickerKind | null;
  handlers: RowHandlers;
  setElement: (id: string, element: HTMLElement | null) => void;
  /** The card can be moved by dragging; `reorderable` is false while the board is not in manual order. */
  dragEnabled?: boolean;
  reorderable?: boolean;
  /** The person may edit this issue (a guest edits only the ones they created); false shows every value as text. */
  editable?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const { issue } = row;
  const has = (id: PropertyId) => properties.includes(id);
  const testKey = String(issue.number > 0 ? issue.number : issue.id);
  const state = data.statesById.get(issue.state_id);
  const cycle = issue.cycle_id ? data.cyclesById?.get(issue.cycle_id) : undefined;
  const project = issue.project_id ? data.projectsById?.get(issue.project_id) : undefined;
  const assignee = issue.assignee_id ? data.membersById.get(issue.assignee_id) : undefined;
  const chips = row.labelIds.flatMap((id) => {
    const label = data.labelsById.get(id);
    return label ? [label] : [];
  });
  const overdue =
    issue.due_date !== null &&
    issue.due_date < today &&
    state?.type !== 'completed' &&
    state?.type !== 'canceled';
  const identifier = row.identifier || (row.pending ? `${teamKey}-…` : '');
  const close = () => handlers.onPicker(row, null);
  const dnd = useRowDnd(row, dragEnabled, identifier || row.issue.title, editable);

  return (
    <RadixPopover.Root open={picker !== null} onOpenChange={(open) => !open && close()}>
      <RadixPopover.Anchor asChild>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the board handles the keys of the focused card */}
        {/* biome-ignore lint/a11y/useSemanticElements: cards are absolutely positioned inside a virtual column */}
        <div
          ref={(element) => {
            setElement(row.id, element);
            dnd.setNodeRef(element);
          }}
          role="listitem"
          className="issue-card"
          data-testid={`issue-${testKey}`}
          data-issue-id={row.id}
          data-dragging={dnd.dragging ? 'true' : undefined}
          data-pending={row.pending ? 'true' : undefined}
          data-selected={selected ? 'true' : undefined}
          data-active={active ? 'true' : undefined}
          aria-current={active ? 'true' : undefined}
          tabIndex={active ? 0 : -1}
          onFocus={() => handlers.onFocus(row)}
          onClick={(event) => handlers.onClick(row, event)}
          {...dnd.rowProps}
        >
          <div className="issue-card__top">
            {dnd.handle({ active, reorderable })}
            {has('identifier') ? (
              <span
                className="issue-row__id"
                title={row.pending && !row.identifier ? t('issues.pendingIdentifier') : undefined}
              >
                {identifier}
              </span>
            ) : null}
            {has('priority') ? (
              <Cell
                editable={editable}
                label={t('picker.priority')}
                className="issue-cell--priority"
                onPick={() => handlers.onPicker(row, 'priority')}
              >
                <PriorityIcon priority={issue.priority} />
              </Cell>
            ) : null}
          </div>
          <TitleCell
            row={row}
            renaming={renaming}
            testKey={testKey}
            handlers={handlers}
            editable={editable}
          />
          <div className="issue-card__meta">
            {has('labels') ? (
              <LabelsCell
                editable={editable}
                label={t('picker.labels')}
                chips={chips}
                more={chips.length > MAX_CHIPS ? chips.length - MAX_CHIPS : 0}
                onPick={() => handlers.onPicker(row, 'labels')}
              />
            ) : null}
            {has('cycle') && cycle ? (
              <Cell
                editable={editable}
                label={`${t('picker.cycle')}: ${cycleName(cycle, t)}`}
                className="issue-cell--cycle"
                onPick={() => handlers.onPicker(row, 'cycle')}
              >
                {cycleName(cycle, t)}
              </Cell>
            ) : null}
            {has('project') && project ? (
              <Cell
                editable={editable}
                label={`${t('picker.project')}: ${project.name}`}
                className="issue-cell--project"
                onPick={() => handlers.onPicker(row, 'project')}
              >
                {project.name}
              </Cell>
            ) : null}
            {has('due') ? (
              <Cell
                editable={editable}
                label={t('issues.row.dueDate')}
                className={overdue ? 'issue-cell--due issue-cell--overdue' : 'issue-cell--due'}
                onPick={() => handlers.onPicker(row, 'due')}
              >
                {issue.due_date ? shortDay(locale, issue.due_date) : ''}
              </Cell>
            ) : null}
            {has('assignee') ? (
              <Cell
                editable={editable}
                label={t('picker.assignee')}
                className="issue-cell--assignee"
                onPick={() => handlers.onPicker(row, 'assignee')}
              >
                {assignee ? (
                  <Avatar name={assignee.name} size="sm" />
                ) : (
                  <span className="issue-cell__none" />
                )}
              </Cell>
            ) : null}
          </div>
        </div>
      </RadixPopover.Anchor>
      {picker ? (
        <RadixPopover.Portal>
          <RadixPopover.Content
            className="popover"
            align="start"
            sideOffset={4}
            onCloseAutoFocus={(event) => {
              // The card keeps the focus it had, so the keys carry on from it.
              event.preventDefault();
              (
                document.querySelector(`[data-issue-id="${row.id}"]`) as HTMLElement | null
              )?.focus();
            }}
          >
            <PickerBody
              kind={picker}
              row={row}
              data={data}
              meId={meId}
              today={today}
              onUpdate={(patch) => handlers.onUpdate(row, patch)}
              onClose={close}
            />
          </RadixPopover.Content>
        </RadixPopover.Portal>
      ) : null}
    </RadixPopover.Root>
  );
});
