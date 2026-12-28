// Saved views and issue templates. A view comes over only when every part of its filter is something the views here can
// say (is, is one of, is empty; on state, state type, assignee, creator, priority, label, cycle, project, milestone) and
// every id in it is an object that comes over too; anything else is left out with its name in the report. Pure.
import type { ViewFilter } from '@torch/shared/views';
import { importedId } from '../ids.ts';
import { LIMITS } from './objects.ts';
import { cleanName, cleanText, cutChars } from './text.ts';
import { type MapContext, type Mapped, noteOf, type SourceItem } from './types.ts';

// biome-ignore lint/suspicious/noExplicitAny: a payload as the source sent it, read field by field
type Rec = Record<string, any>;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const idOf = (value: unknown): string | null =>
  value && typeof value === 'object' && typeof (value as Rec).id === 'string'
    ? (value as Rec).id
    : null;
const isoOrNull = (value: unknown): string | null => {
  const t = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

class Unsupported extends Error {}

/** `{ eq: x }` or `{ in: [x, ...] }`, nothing else: the values. */
function valuesOf(comparison: unknown): unknown[] {
  if (!comparison || typeof comparison !== 'object' || Array.isArray(comparison))
    throw new Unsupported('shape');
  const keys = Object.keys(comparison);
  if (keys.length !== 1) throw new Unsupported('operators');
  const c = comparison as Rec;
  if (keys[0] === 'eq') return [c.eq];
  if (keys[0] === 'in' && Array.isArray(c.in)) return c.in as unknown[];
  throw new Unsupported(`operator ${keys[0]}`);
}

const isNull = (value: unknown): boolean =>
  !!value &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  (value as Rec).null === true;

/** `{ id: <comparison> }` (possibly inside `some`) as a list of ids; or `none` for `{ null: true }`. */
function refs(value: unknown, allowNone: boolean): string[] {
  if (isNull(value)) {
    if (!allowNone) throw new Unsupported('null');
    return ['none'];
  }
  const inner =
    value && typeof value === 'object' && 'some' in (value as Rec) ? (value as Rec).some : value;
  if (
    !inner ||
    typeof inner !== 'object' ||
    Object.keys(inner).length !== 1 ||
    !('id' in (inner as Rec))
  ) {
    throw new Unsupported('reference');
  }
  return valuesOf((inner as Rec).id).map((v) => {
    if (typeof v !== 'string') throw new Unsupported('id');
    return v;
  });
}

const need = <T>(value: T | undefined | null): T => {
  if (value === undefined || value === null) throw new Unsupported('unknown reference');
  return value;
};

export function convertFilter(data: unknown, ctx: MapContext): ViewFilter {
  const filter: ViewFilter = {};
  if (data === null || data === undefined) return filter;
  if (typeof data !== 'object' || Array.isArray(data)) throw new Unsupported('shape');
  for (const [key, value] of Object.entries(data as Rec)) {
    switch (key) {
      case 'priority': {
        const list = valuesOf(value);
        if (!list.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 4))
          throw new Unsupported('priority');
        filter.priority = list as number[];
        break;
      }
      case 'state': {
        const inner = value as Rec;
        const keys = inner && typeof inner === 'object' ? Object.keys(inner) : [];
        if (keys.length === 1 && keys[0] === 'type') {
          const types = valuesOf(inner.type);
          const known = [
            'triage',
            'backlog',
            'unstarted',
            'started',
            'completed',
            'canceled',
            'duplicate',
          ];
          if (!types.every((t) => typeof t === 'string' && known.includes(t)))
            throw new Unsupported('state type');
          filter.stateType = [
            ...new Set((types as string[]).map((t) => (t === 'duplicate' ? 'canceled' : t))),
          ] as ViewFilter['stateType'];
        } else {
          filter.state = refs(value, false).map((id) => need(ctx.states.get(id)).id);
        }
        break;
      }
      case 'assignee':
      case 'creator': {
        const list = refs(value, key === 'assignee').map((id) => {
          if (id === 'none') return 'none';
          const person = need(ctx.people.get(id));
          if (person.how === 'service') throw new Unsupported('service person');
          return person.memberId;
        });
        if (key === 'assignee') filter.assignee = list;
        else filter.creator = list;
        break;
      }
      case 'labels':
      case 'label':
        filter.label = refs(value, false).map((id) => {
          const label = need(ctx.labels.get(id));
          if (label.skipped) throw new Unsupported('group label');
          return label.id;
        });
        break;
      case 'cycle':
        filter.cycle = refs(value, true).map((id) =>
          id === 'none' ? id : need(ctx.cycles.get(id)).id,
        );
        break;
      case 'project':
        filter.project = refs(value, true).map((id) =>
          id === 'none' ? id : need(ctx.projects.get(id)).id,
        );
        break;
      case 'projectMilestone':
        filter.milestone = refs(value, true).map((id) =>
          id === 'none' ? id : need(ctx.milestones.get(id)).id,
        );
        break;
      default:
        throw new Unsupported(`field ${key}`);
    }
  }
  return filter;
}

export function mapView(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const teamExt = item.teamExternalId ?? idOf(p.team);
  const name = cutChars(cleanName(p.name) || 'View', LIMITS.viewName);
  const skip = (reason: string) => ({
    skip: noteOf('view_skipped', 'warning', 'view', {
      teamExternalId: teamExt,
      // A personal view is read by its owner alone, and the report by every administrator.
      identifier: p.shared === true ? name.text : null,
      data: { reason },
    }),
  });
  if (str(p.modelName) !== 'Issue') return skip(`model ${str(p.modelName)}`);
  // A view here belongs to a team, and no screen lists one that has none: stored, nobody would ever see it.
  if (!teamExt) return skip('no_team');
  const team = ctx.teams.get(teamExt);
  if (!team || team.blocked) return skip('team');
  let filters: ViewFilter;
  try {
    filters = convertFilter(p.filterData, ctx);
  } catch (error) {
    return skip(error instanceof Unsupported ? error.message : 'filter');
  }
  const shared = p.shared === true;
  const ownerRef = idOf(p.owner) ?? idOf(p.creator);
  const owner = ownerRef ? ctx.people.get(ownerRef) : undefined;
  if (!shared && (!owner || owner.how === 'service')) return skip('owner');
  const notes = name.cut
    ? [
        noteOf('value_shortened', 'warning', 'view', {
          teamExternalId: teamExt,
          identifier: name.text,
          data: { field: 'name', to: LIMITS.viewName },
        }),
      ]
    : [];
  return {
    kind: 'view',
    id: importedId(ctx.workspaceId, 'view', item.externalId),
    externalId: item.externalId,
    teamExternalId: teamExt,
    url: null,
    fields: {
      teamId: team.id,
      ownerId: owner && owner.how !== 'service' ? owner.memberId : null,
      name: name.text,
      filters,
      display: {},
      shared,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      updatedAt: isoOrNull(p.updatedAt) ?? ctx.now.toISOString(),
    },
    sets: {},
    files: [],
    notes,
  };
}

export function mapTemplate(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const teamExt = item.teamExternalId ?? idOf(p.team);
  const name = cutChars(cleanName(p.name) || 'Template', LIMITS.templateName);
  const skip = (reason: string) => ({
    skip: noteOf('template_skipped', 'info', 'template', {
      teamExternalId: teamExt,
      identifier: name.text,
      data: { reason, type: str(p.type) },
    }),
  });
  if (str(p.type) !== 'issue') return skip('type');
  const team = teamExt ? ctx.teams.get(teamExt) : undefined;
  if (!team || team.blocked) return skip(teamExt ? 'team' : 'no_team');
  const notes = name.cut
    ? [
        noteOf('value_shortened', 'warning', 'template', {
          teamExternalId: teamExt,
          identifier: name.text,
          data: { field: 'name', to: LIMITS.templateName },
        }),
      ]
    : [];
  const fields: Record<string, string> = {};
  const title = cleanName(p.templateData?.title);
  if (title) fields.title = cutChars(title, LIMITS.issueTitle).text;
  const description = cutChars(cleanText(p.content), LIMITS.issueDescription);
  if (description.text.trim() !== '') fields.description = description.text;
  if (description.cut)
    notes.push(
      noteOf('value_shortened', 'warning', 'template', {
        teamExternalId: teamExt,
        identifier: name.text,
        data: { field: 'description', to: LIMITS.issueDescription },
      }),
    );
  return {
    kind: 'template',
    id: importedId(ctx.workspaceId, 'template', item.externalId),
    externalId: item.externalId,
    teamExternalId: teamExt,
    url: null,
    fields: { teamId: team.id, name: name.text, fields },
    sets: {},
    files: [],
    notes,
  };
}
