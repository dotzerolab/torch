// What the screens ask about a saved view: is the view on screen still the saved one, and may this person change it.
import { canDeleteView, canEditView } from '@torch/shared/permissions';
import type { SavedViewDto, ViewDisplay, ViewFilter } from '@torch/shared/views';

/** One field of a filter, as a sorted list of what it holds; nothing for an empty one. */
function canonicalFilter(filter: ViewFilter): string {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(filter).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (Array.isArray(value)) {
      if (value.length > 0) out[name] = [...value].sort();
    } else if (typeof value === 'string') {
      if (value.trim() !== '') out[name] = value.trim();
    } else if (value !== undefined) {
      out[name] = value;
    }
  }
  return JSON.stringify(out);
}

/** The display options as text, in the order of the defaults (the properties keep their order: it is the column order). */
const canonicalDisplay = (display: ViewDisplay): string =>
  JSON.stringify(Object.entries(display).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Is what is on screen the saved view as it was saved? A filter does not care about the order of its values. */
export function sameView(
  current: { filter: ViewFilter; display: ViewDisplay },
  saved: Pick<SavedViewDto, 'filters' | 'display'>,
): boolean {
  return (
    canonicalFilter(current.filter) === canonicalFilter(saved.filters) &&
    canonicalDisplay(current.display) === canonicalDisplay(saved.display)
  );
}

type Who = { workspaceId: string; memberId: string; role: 'owner' | 'admin' | 'member' | 'guest' };
type Where = { id: string; private: boolean };

const access = (who: Who, team: Where) =>
  [
    { ...who, teamIds: new Set([team.id]) },
    { id: team.id, workspaceId: who.workspaceId, private: team.private },
  ] as const;

/** Whether the button that saves changes to a view is offered; the server answers every write all the same. */
export function canEditSavedView(
  who: Who,
  team: Where,
  view: Pick<SavedViewDto, 'ownerId' | 'shared'>,
): boolean {
  return canEditView(...access(who, team), view);
}

/** Whether the button that deletes a view is offered (a guest who owns a shared view may delete it, not change it). */
export function canDeleteSavedView(
  who: Who,
  team: Where,
  view: Pick<SavedViewDto, 'ownerId' | 'shared'>,
): boolean {
  return canDeleteView(...access(who, team), view);
}
