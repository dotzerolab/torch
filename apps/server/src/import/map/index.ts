// One entry for every kind: what an object of the source becomes here. `null` for the staged kinds that are no object
// of their own (a person is planned by `planPeople`; a membership, a project of an initiative and an update of an
// initiative are read into the object they belong to).
import type { StagedKind } from '@torch/shared/import-access';
import {
  mapComment,
  mapCycle,
  mapDocument,
  mapInitiative,
  mapIssue,
  mapLabel,
  mapLink,
  mapMilestone,
  mapProject,
  mapProjectUpdate,
  mapRelation,
  mapState,
  mapTeam,
} from './objects.ts';
import type { MapContext, Mapped, SourceItem } from './types.ts';
import { mapTemplate, mapView } from './views.ts';

export function mapItem(kind: StagedKind, item: SourceItem, ctx: MapContext): Mapped | null {
  switch (kind) {
    case 'team':
      return mapTeam(item, ctx);
    case 'state':
      return mapState(item, ctx);
    case 'label':
      return mapLabel(item, ctx);
    case 'cycle':
      return mapCycle(item, ctx);
    case 'project':
      return mapProject(item, ctx);
    case 'milestone':
      return mapMilestone(item, ctx);
    case 'project_update':
      return mapProjectUpdate(item, ctx);
    case 'initiative':
      return mapInitiative(item, ctx);
    case 'document':
      return mapDocument(item, ctx);
    case 'issue':
      return mapIssue(item, ctx);
    case 'relation':
      return mapRelation(item, ctx);
    case 'comment':
      return mapComment(item, ctx);
    case 'link':
      return mapLink(item, ctx);
    case 'view':
      return mapView(item, ctx);
    case 'template':
      return mapTemplate(item, ctx);
    default:
      return null;
  }
}
