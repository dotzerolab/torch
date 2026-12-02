// What a drop changes. Dropping a card in a group sets what the group stands for (a state, an assignee, a priority) and
// puts it where it was dropped among the cards that are on screen there: between its two neighbours (builder decision 7).
// The answer is the patch of ONE write: the order and the group field together.
import { DEFAULT_DISPLAY, type ViewDisplay } from '@torch/shared/views';
import type { SyncedWorkflowState } from '../../sync/collections.ts';
import type { IssueRow, Section } from './engine.ts';
import { sortOrderBetween } from './sort-order.ts';

export type DropPatch = {
  stateId?: string;
  assigneeId?: string | null;
  priority?: number;
  sortOrder?: number;
};

/** Cards can be put in an order of the person's own only while the list is in manual order. */
export const canReorderWithin = (display: Pick<ViewDisplay, 'order'>): boolean =>
  display.order === (DEFAULT_DISPLAY.order as ViewDisplay['order']);

/** The change of the group field of `section` for a card that is in another group; null when the section cannot take it. */
function groupChange(
  section: Pick<Section, 'group' | 'id'>,
  dragged: IssueRow,
  states: readonly SyncedWorkflowState[],
): DropPatch | 'same' | null {
  const { issue } = dragged;
  switch (section.group) {
    case 'state':
      if (!section.id) return null;
      return section.id === issue.state_id ? 'same' : { stateId: section.id };
    case 'stateType': {
      const current = states.find((state) => state.id === issue.state_id);
      if (current?.type === section.id) return 'same';
      const target = states
        .filter((state) => state.type === section.id && state.archived_at === null)
        .sort((a, b) => a.position - b.position)[0];
      return target ? { stateId: target.id } : null;
    }
    case 'assignee': {
      const next = section.id ?? null;
      return next === issue.assignee_id ? 'same' : { assigneeId: next };
    }
    case 'priority': {
      const next = Number(section.id);
      if (!Number.isInteger(next)) return null;
      return next === issue.priority ? 'same' : { priority: next };
    }
    case 'none':
      return 'same';
    default:
      return null;
  }
}

/**
 * The patch for dropping `dragged` into `section` at `index`, counted among the section's cards without the dragged one
 * (0 is above the first). Null when nothing changes or the drop is not allowed: the group has nothing to set (a team), or the
 * card stays in its group in a list that is not in manual order.
 */
export function dropTarget(
  section: Section,
  index: number,
  dragged: IssueRow,
  states: readonly SyncedWorkflowState[],
  display: Pick<ViewDisplay, 'order'> = DEFAULT_DISPLAY,
): DropPatch | null {
  const group = groupChange(section, dragged, states);
  if (group === null) return null;
  const patch: DropPatch = group === 'same' ? {} : { ...group };
  if (canReorderWithin(display)) {
    const others = section.rows.filter((row) => row.id !== dragged.id);
    const at = Math.max(0, Math.min(others.length, index));
    patch.sortOrder = sortOrderBetween(
      at > 0 ? (others[at - 1] as IssueRow).issue.sort_order : null,
      at < others.length ? (others[at] as IssueRow).issue.sort_order : null,
    );
  } else if (group === 'same') {
    return null;
  }
  return patch;
}
