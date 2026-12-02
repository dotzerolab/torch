// What the "+" of a section or a column starts a new issue with: the value the group stands for, so an issue added under
// "In Progress" is in progress and one added under an assignee is theirs. Null where the group has no such value.
import type { SyncedWorkflowState } from '../../sync/collections.ts';
import type { CreateDefaults } from '../create-store.ts';
import type { Section } from './engine.ts';

export function quickAddDefaults(
  section: Pick<Section, 'group' | 'id'>,
  states: readonly SyncedWorkflowState[],
): CreateDefaults | null {
  switch (section.group) {
    case 'state': {
      const state = states.find((candidate) => candidate.id === section.id);
      return state && state.archived_at === null ? { stateId: state.id } : null;
    }
    case 'stateType': {
      const first = states
        .filter((state) => state.type === section.id && state.archived_at === null)
        .sort((a, b) => a.position - b.position)[0];
      return first ? { stateId: first.id } : null;
    }
    case 'assignee':
      return section.id ? { assigneeId: section.id } : {};
    case 'priority': {
      const priority = Number(section.id);
      return Number.isInteger(priority) ? { priority } : null;
    }
    default:
      return null;
  }
}
