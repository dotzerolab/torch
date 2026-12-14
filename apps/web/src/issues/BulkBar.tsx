// The bar at the bottom of the list or board while issues are selected: one change for all of them. Each change is a
// separate write per issue (so the server can refuse some and not others), and the answer says how many it accepted.
import type { IssueUpdateInput } from '@torch/shared/mutations/issue';
import { Archive, X } from 'lucide-react';
import { useMemo } from 'react';
import { Button } from '../design/components/Button.tsx';
import { IconButton } from '../design/components/IconButton.tsx';
import { Popover } from '../design/components/Popover.tsx';
import { useToast } from '../design/components/Toast.tsx';
import { useT, useTn } from '../design/locale.tsx';
import type { TeamData } from './data.ts';
import { PickerBody } from './IssueRow.tsx';
import { applyBulk, type BulkResult, MAX_BULK } from './model/bulk.ts';
import type { IssueRow } from './model/engine.ts';
import { useSelection } from './SelectionContext.tsx';
import type { PickerKind } from './useListKeys.ts';

const KINDS: { kind: PickerKind; label: string }[] = [
  { kind: 'state', label: 'picker.state' },
  { kind: 'priority', label: 'picker.priority' },
  { kind: 'assignee', label: 'picker.assignee' },
  { kind: 'labels', label: 'picker.labels' },
  { kind: 'due', label: 'picker.dueDate' },
  { kind: 'cycle', label: 'picker.cycle' },
  { kind: 'project', label: 'picker.project' },
];

export type BulkHandlers = {
  /** Changes one issue; rejects with the refusal of the server. */
  onUpdate: (row: IssueRow, patch: IssueUpdateInput) => Promise<void>;
  onArchive: (row: IssueRow, archived: boolean) => Promise<void>;
};

/** The labels every selected issue has: what the label picker shows as checked. */
function commonLabels(rows: readonly IssueRow[]): string[] {
  const [first, ...rest] = rows;
  if (!first) return [];
  return first.labelIds.filter((id) => rest.every((row) => row.labelIds.includes(id)));
}

export function BulkBar({
  rows,
  data,
  meId,
  today,
  onUpdate,
  onArchive,
}: BulkHandlers & { rows: readonly IssueRow[]; data: TeamData; meId: string; today: string }) {
  const t = useT();
  const tn = useTn();
  const toast = useToast();
  const selection = useSelection();
  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  // In the order they were selected; a row that left the list (a filter, a delete) is not part of the change any more.
  const selected = useMemo(
    () => [...selection.ids].flatMap((id) => byId.get(id) ?? []),
    [selection.ids, byId],
  );
  if (selected.length === 0) return null;
  const tooMany = selected.length > MAX_BULK;

  const report = (total: number, failed: BulkResult['failed']) => {
    const refused = failed.map((entry) => entry.id);
    toast.show({
      message: t('bulk.result', { ok: String(total - failed.length), total: String(total) }),
      tone: failed.length > 0 ? 'error' : 'info',
      ...(failed.length > 0
        ? {
            actionLabel: t('bulk.showRefused'),
            onAction: () => {
              selection.clear();
              selection.setMany(refused, true);
            },
          }
        : {}),
    });
  };

  /** Runs one change over the selection: archived issues are refused without being sent. */
  const run = async <P,>(
    patch: P,
    send: (row: IssueRow, patch: P) => Promise<void>,
    options: { archivedIsRefused: boolean },
  ) => {
    const targets = selected.filter((row) => row.issue.archived_at === null);
    const skipped = options.archivedIsRefused
      ? selected
          .filter((row) => row.issue.archived_at !== null)
          .map((row) => ({ id: row.id, code: 'issue_archived' }))
      : [];
    const result = await applyBulk(
      targets.map((row) => row.id),
      patch,
      (id, change) => send(byId.get(id) as IssueRow, change),
    );
    const failed = [...skipped, ...result.failed];
    const order = new Map(selected.map((row, index) => [row.id, index]));
    failed.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    report(options.archivedIsRefused ? selected.length : targets.length, failed);
  };

  const first = selected[0] as IssueRow;
  // What the pickers show as current: the first selected issue's values, and the labels they all have.
  const current: IssueRow = { ...first, labelIds: commonLabels(selected) };
  // A team without cycles has no cycle button.
  // A workspace whose projects are not known has no project button.
  const kinds = KINDS.filter(
    ({ kind }) =>
      (kind !== 'cycle' || data.cycles !== undefined) &&
      (kind !== 'project' || data.projects !== undefined),
  );
  // A project is offered only when it lists the team of every selected issue.
  const teamIds = [...new Set(selected.map((row) => row.issue.team_id))];

  return (
    <div className="bulk-bar" role="toolbar" aria-label={t('bulk.label')} data-testid="bulk-bar">
      <span className="bulk-bar__count" aria-live="polite">
        {tn('bulk.selected', selected.length)}
      </span>
      {tooMany ? (
        <span className="bulk-bar__note" role="status">
          {t('bulk.tooMany', { max: String(MAX_BULK) })}
        </span>
      ) : null}
      {kinds.map(({ kind, label }) => (
        <Popover
          key={kind}
          open={selection.bulkPicker === kind}
          onOpenChange={(open) => selection.openBulkPicker(open ? kind : null)}
          label={t(label)}
          trigger={
            <Button size="sm" disabled={tooMany} data-kind={kind}>
              {t(label)}
            </Button>
          }
        >
          <PickerBody
            kind={kind}
            row={current}
            data={data}
            meId={meId}
            today={today}
            teamIds={teamIds}
            onUpdate={(patch) => {
              void run(patch, onUpdate, { archivedIsRefused: true });
            }}
            onClose={() => selection.openBulkPicker(null)}
          />
        </Popover>
      ))}
      <Button
        size="sm"
        disabled={tooMany}
        onClick={() => {
          void run(true, (row, archived) => onArchive(row, archived), { archivedIsRefused: false });
        }}
      >
        <Archive size={14} aria-hidden="true" />
        {t('bulk.archive')}
      </Button>
      <span className="bulk-bar__spacer" />
      <IconButton
        size="sm"
        label={t('bulk.clear')}
        icon={<X size={14} aria-hidden="true" />}
        onClick={selection.clear}
      />
    </div>
  );
}
