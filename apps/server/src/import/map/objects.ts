// One function per kind of object: what the source sent, as the row (and the sets) it becomes here. Pure.
//
// Names and texts come from another tool, so they are cleaned (no control or bidirectional characters, no broken
// surrogates), cut to the length the row allows on whole characters, and every cut is a line in the report. Nothing is
// dropped without a line: an object that cannot come over is `{ skip }` with the reason. Every note about an object of a
// team carries that team's id, because the report is shown only to people who can see the team.

import type { ImportKind, ImportNote } from '@torch/shared/import-access';
import { isValidTimezone, localDay, wallOf } from '@torch/shared/planning/calendar';
import { importedId } from '../ids.ts';
import { embeddedFileId, type FileOwner, rewriteMarkdown } from './markdown.ts';
import type { PersonPlan } from './people.ts';
import { charLength, cleanName, cleanText, cutChars, sha256Hex } from './text.ts';
import {
  type Appendix,
  type FileRef,
  type MapContext,
  type Mapped,
  noteOf,
  type SourceItem,
  type TeamInfo,
} from './types.ts';

export type TeamFields = {
  key: string;
  name: string;
  private: boolean;
  timezone: string;
  cyclesEnabled: boolean;
  cycleWeeks: number;
  cycleStartWeekday: number;
  cycleStartMinute: number;
  cycleUpcoming: number;
  triageEnabled: boolean;
  estimateScale: 'off' | 'linear' | 'fibonacci' | 'exponential';
  movingFrom: 'linear';
};

// biome-ignore lint/suspicious/noExplicitAny: a payload as the source sent it, read field by field
type Rec = Record<string, any>;

// ---------------------------------------------------------------- shared helpers

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const idOf = (value: unknown): string | null =>
  value && typeof value === 'object' && typeof (value as Rec).id === 'string'
    ? (value as Rec).id
    : null;
const nodesOf = (value: unknown): Rec[] =>
  Array.isArray((value as Rec | null)?.nodes) ? ((value as Rec).nodes as Rec[]) : [];
const isoOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string' || value === '') return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
const dayOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day) ? day : null;
};
const clamp = (n: number, low: number, high: number): number => Math.min(high, Math.max(low, n));
const sortedUnique = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** Limits of the rows and of the rules of the service that writes them. */
export const LIMITS = {
  issueTitle: 255,
  issueDescription: 100_000,
  comment: 20_000,
  projectName: 120,
  projectSummary: 255,
  projectContent: 100_000,
  projectUpdate: 20_000,
  milestoneName: 120,
  milestoneDescription: 10_000,
  initiativeName: 120,
  initiativeDescription: 10_000,
  documentTitle: 255,
  documentBody: 100_000,
  cycleName: 80,
  linkTitle: 255,
  linkUrl: 2048,
  viewName: 80,
  templateName: 80,
} as const;
/** How much room a text keeps for its "Full text" link when it is cut. */
const CUT_MARGIN = 200;

function scopeNotes(notes: ImportNote[], teamExternalId: string | null): ImportNote[] {
  return notes.map((n) =>
    n.teamExternalId === null && teamExternalId ? { ...n, teamExternalId } : n,
  );
}

function done<F extends Record<string, unknown>>(
  kind: ImportKind,
  item: SourceItem,
  ctx: MapContext,
  parts: {
    fields: F;
    sets?: Record<string, string[]>;
    files?: FileRef[];
    notes?: ImportNote[];
    team: string | null;
    url?: string | null;
  },
): Mapped<F> {
  return {
    kind,
    id: importedId(ctx.workspaceId, kind, item.externalId),
    externalId: item.externalId,
    teamExternalId: parts.team,
    url: typeof parts.url === 'string' && /^https?:\/\//.test(parts.url) ? parts.url : null,
    fields: parts.fields,
    sets: parts.sets ?? {},
    files: parts.files ?? [],
    notes: scopeNotes(parts.notes ?? [], parts.team),
  };
}

function skipped(
  kind: ImportKind,
  item: SourceItem,
  team: string | null,
  code: ImportNote['code'],
  severity: ImportNote['severity'],
  identifier: string | null,
  data: ImportNote['data'] = {},
): { skip: ImportNote } {
  return {
    skip: noteOf(code, severity, kind, {
      teamExternalId: team,
      identifier: identifier ? cutChars(identifier, 120).text : item.externalId,
      data,
    }),
  };
}

/** The team an object lives in, if it is one we import. Anything else is a skipped line. */
function teamOf(ctx: MapContext, teamExternalId: string | null): TeamInfo | null {
  const team = teamExternalId ? ctx.teams.get(teamExternalId) : undefined;
  return team && !team.blocked ? team : null;
}

/**
 * The team a note about a project or an initiative is filed under: the first private team it touches, else the first one.
 * The report is shown only to people who can see that team, so the safe choice is the most restrictive one.
 */
function scopeOf(ctx: MapContext, teamExternalIds: string[]): string | null {
  const teams = teamExternalIds.map((t) => ctx.teams.get(t)).filter((t): t is TeamInfo => !!t);
  return (teams.find((t) => t.private) ?? teams[0])?.externalId ?? null;
}

type Author = { plan: PersonPlan; name: string | null };

/** Who wrote it. Nobody, a bot or an outside person: the "Linear" member, with their name (when known) kept for the text. */
function authorOf(ctx: MapContext, userRef: unknown, payload: Rec): Author {
  const id = idOf(userRef);
  const plan = id ? ctx.people.get(id) : undefined;
  if (plan) return { plan, name: null };
  const name =
    cleanName(payload.botActor?.name) ||
    cleanName(payload.botActor?.userDisplayName) ||
    cleanName(payload.externalUser?.name) ||
    cleanName(payload.externalUser?.displayName) ||
    cleanName(payload.externalUserCreator?.name) ||
    cleanName(payload.externalUserCreator?.displayName);
  return { plan: ctx.linearAuthor, name: name || null };
}

const byLine = (author: Author): string => (author.name ? `*${author.name}, in Linear:*\n\n` : '');

/** A person here (never the "Linear" member) for an assignee, a lead, an owner. */
function personOf(ctx: MapContext, ref: unknown): string | null {
  const id = idOf(ref);
  const plan = id ? ctx.people.get(id) : undefined;
  return plan && plan.how !== 'service' ? plan.memberId : null;
}

// ---------------------------------------------------------------- texts

type Field = 'description' | 'body' | 'content';

const FIELD_OF: Partial<Record<ImportKind, Field>> = {
  issue: 'description',
  comment: 'body',
  project_update: 'body',
  project: 'content',
  document: 'content',
  initiative: 'content',
  milestone: 'description',
};

const OWNER_TYPE: Partial<Record<ImportKind, FileOwner['type']>> = {
  issue: 'issue',
  comment: 'issue',
  project_update: 'project_update',
  project: 'project',
  document: 'document',
  initiative: 'initiative',
};

function sectionOf(entry: Appendix): string {
  const day = entry.at ? entry.at.slice(0, 10) : 'undated';
  const who = entry.authorName ? `, ${cleanName(entry.authorName)}` : '';
  return `#### ${day} · ${entry.heading}${who}\n\n${cleanText(entry.text)}`;
}

function linksSection(links: Rec[]): string {
  const lines = links
    .map((l) => {
      const url = str(l.url);
      if (!/^https?:\/\//.test(url)) return null;
      const label = cleanName(l.label) || url;
      return `- [${label.replace(/[[\]]/g, '')}](${url})`;
    })
    .filter((l): l is string => l !== null);
  return lines.length > 0 ? `#### Links\n\n${lines.join('\n')}` : '';
}

/** The text of an object before it is rewritten: its own text, what goes under it, in the order they are read. */
function rawTextOf(kind: ImportKind, item: SourceItem, ctx: MapContext, author?: Author): string {
  const field = FIELD_OF[kind];
  const p = item.payload;
  const own = field ? cleanText(p[field]) : '';
  const parts: string[] = [];
  if (kind === 'comment' && typeof p.quotedText === 'string' && p.quotedText.trim() !== '') {
    parts.push(
      cleanText(p.quotedText)
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n'),
    );
  }
  parts.push(own);
  if (kind === 'milestone') {
    const extra = cleanText(p.documentContent?.content);
    if (extra && extra !== own) parts.push(extra);
  }
  if (kind === 'project') parts.push(linksSection(nodesOf(p.externalLinks)));
  if (kind === 'initiative') parts.push(linksSection(nodesOf(p.links)));
  if (
    kind === 'project' ||
    kind === 'initiative' ||
    kind === 'document' ||
    kind === 'project_update'
  ) {
    for (const entry of ctx.appendix.get(item.externalId) ?? []) parts.push(sectionOf(entry));
  }
  const body = parts.filter((part) => part !== '').join('\n\n');
  return `${author ? byLine(author) : ''}${body}`;
}

type Composed = {
  text: string;
  files: { id: string; sourceKey: string }[];
  unresolved: number;
};

function composeText(
  kind: ImportKind,
  item: SourceItem,
  ctx: MapContext,
  owner: FileOwner,
  author?: Author,
): Composed {
  const raw = rawTextOf(kind, item, ctx, author);
  return rewriteMarkdown(raw, {
    workspaceId: ctx.workspaceId,
    owner,
    orgUrlKeys: ctx.orgUrlKeys,
    fileHosts: ctx.fileHosts,
    identifiers: ctx.identifiers,
    handles: ctx.handles,
  });
}

/**
 * The whole text of an object as it will read here, before it is cut to fit. The file made of a text that is too long
 * holds exactly this, so the file phase asks for it again by the same name.
 */
export function textOf(
  kind: ImportKind,
  item: SourceItem,
  ctx: MapContext,
  owner: FileOwner,
  author?: Author,
): string {
  return composeText(kind, item, ctx, owner, author).text;
}

/** The kinds whose text can be kept whole as a file, and so asked for again by the file phase. */
export const TEXT_KINDS = [
  'issue',
  'comment',
  'project',
  'project_update',
  'initiative',
  'document',
] as const;
export type TextKind = (typeof TEXT_KINDS)[number];

/**
 * The text of one staged object as the mapping composed it before cutting, or null when the mapping would not have made one
 * (a comment of nothing that holds files). The file made of a text that was too long is this, under the name
 * `text:<sha256>`, so the caller compares that name to find the object it came from.
 */
export function fullTextOf(kind: TextKind, item: SourceItem, ctx: MapContext): string | null {
  const p = item.payload;
  switch (kind) {
    case 'issue': {
      const identifier = str(p.identifier);
      const rawTitle = cleanName(p.title) || identifier || 'Untitled';
      const titleCut = cutChars(rawTitle, LIMITS.issueTitle).cut;
      const owner = ownerOf('issue', item, ctx);
      return issueComposed(item, ctx, owner, authorOf(ctx, p.creator, p), rawTitle, titleCut).text;
    }
    case 'comment': {
      const issueExt = idOf(p.issue) ?? idOf(p.documentContent?.issue);
      if (!issueExt) return null;
      return textOf(
        'comment',
        item,
        ctx,
        ownerOf('comment', item, ctx, issueExt),
        authorOf(ctx, p.user, p),
      );
    }
    case 'project_update':
      return textOf(
        'project_update',
        item,
        ctx,
        ownerOf(kind, item, ctx),
        authorOf(ctx, p.user, p),
      );
    default:
      return textOf(kind, item, ctx, ownerOf(kind, item, ctx));
  }
}

function ownerOf(
  kind: ImportKind,
  item: SourceItem,
  ctx: MapContext,
  issueExternalId?: string,
): FileOwner {
  const type = OWNER_TYPE[kind] ?? 'issue';
  const externalId = kind === 'comment' && issueExternalId ? issueExternalId : item.externalId;
  const ownerKind = type === 'issue' ? 'issue' : (kind as ImportKind);
  return { type, externalId, id: importedId(ctx.workspaceId, ownerKind, externalId) };
}

type Fitted = { text: string; files: FileRef[]; notes: ImportNote[] };

/**
 * A text no longer than `max` characters. A longer one is cut where `[Full text](embed:<id>)` still fits and the whole of
 * it is kept as a file, so nothing is lost; the cut is a line in the report. `fileAllowed` is false for a text whose
 * owner cannot hold a file: it is only cut.
 */
function fit(
  composed: Composed,
  max: number,
  field: string,
  owner: FileOwner,
  ctx: MapContext,
  kind: ImportKind,
  fileAllowed = true,
): Fitted {
  const files: FileRef[] = composed.files.map((f) => ({
    ...f,
    ownerType: owner.type,
    ownerId: owner.id,
  }));
  const notes: ImportNote[] = [];
  const length = charLength(composed.text);
  if (composed.unresolved > 0) {
    notes.push(
      noteOf('mention_unresolved', 'warning', kind, {
        data: { field, count: composed.unresolved },
      }),
    );
  }
  if (length <= max) return { text: composed.text, files, notes };
  if (!fileAllowed) {
    notes.push(
      noteOf('value_shortened', 'warning', kind, { data: { field, from: length, to: max } }),
    );
    return { text: cutChars(composed.text, max).text, files, notes };
  }
  const sourceKey = `text:${sha256Hex(composed.text)}`;
  const id = embeddedFileId(ctx.workspaceId, owner, sourceKey);
  const link = `\n\n[Full text](embed:${id})`;
  const head = cutChars(composed.text, max - CUT_MARGIN).text;
  files.push({ id, sourceKey, ownerType: owner.type, ownerId: owner.id });
  notes.push(
    noteOf('value_shortened', 'warning', kind, {
      data: { field, from: length, to: charLength(head) + charLength(link), file: true },
    }),
  );
  return { text: head + link, files, notes };
}

/** A name or a title: cleaned, at most `max` characters, a cut noted. */
function nameOf(
  value: unknown,
  max: number,
  field: string,
  kind: ImportKind,
  fallback: string,
  notes: ImportNote[],
): string {
  const clean = cleanName(value) || fallback;
  const cut = cutChars(clean, max);
  if (cut.cut)
    notes.push(
      noteOf('value_shortened', 'warning', kind, {
        data: { field, from: charLength(clean), to: max },
      }),
    );
  return cut.text;
}

// ---------------------------------------------------------------- team, state, label, cycle

export function mapTeam(item: SourceItem, ctx: MapContext): Mapped<TeamFields> {
  const info = ctx.teams.get(item.externalId);
  const p = item.payload;
  if (!info)
    return skipped('team', item, item.externalId, 'unknown_value', 'warning', str(p.key), {
      field: 'team',
    });
  const first = info.blockers[0];
  if (first) return { skip: first };

  const notes: ImportNote[] = [];
  let timezone = str(p.timezone);
  if (!isValidTimezone(timezone)) {
    notes.push(noteOf('unknown_value', 'warning', 'team', { data: { field: 'timezone' } }));
    timezone = 'UTC';
  }
  const cycleWeeks = clamp(Math.round(Number(p.cycleDuration) || 2), 1, 8);
  const weekday = Number(p.cycleStartDay);
  const cycleStartWeekday =
    weekday === 0 || Number.isNaN(weekday)
      ? Number.isNaN(weekday)
        ? 1
        : 7
      : clamp(Math.round(weekday), 1, 7);
  const cycleUpcoming = clamp(Math.round(Number(p.upcomingCycleCount) || 2), 1, 6);
  if (Number(p.cycleCooldownTime) > 0) {
    notes.push(
      noteOf('cooldown_ignored', 'info', 'team', { data: { weeks: Number(p.cycleCooldownTime) } }),
    );
  }
  // The minute of the day cycles start at, from the newest cycle, in the team's zone.
  let latest: { startsAt: string } | null = null;
  for (const cycle of ctx.cycles.values()) {
    if (cycle.teamExternalId === item.externalId && (!latest || cycle.startsAt > latest.startsAt))
      latest = cycle;
  }
  const cycleStartMinute = latest ? wallOf(new Date(latest.startsAt), timezone).minute : 0;

  const scale = str(p.issueEstimationType);
  let estimateScale: TeamFields['estimateScale'];
  if (scale === 'tShirt') estimateScale = 'fibonacci';
  else if (scale === 'linear' || scale === 'fibonacci' || scale === 'exponential')
    estimateScale = scale;
  else {
    estimateScale = 'off';
    if (scale !== 'notUsed' && scale !== '')
      notes.push(
        noteOf('unknown_value', 'warning', 'team', {
          data: { field: 'estimateScale', value: scale },
        }),
      );
  }
  if (!['public', 'private', 'restricted'].includes(str(p.visibility))) {
    notes.push(noteOf('unknown_value', 'warning', 'team', { data: { field: 'visibility' } }));
  }
  if (p.parent)
    notes.push(noteOf('not_imported', 'info', 'team', { data: { what: 'parent_team' } }));

  for (const userId of info.pending) {
    const person = ctx.people.get(userId);
    notes.push(
      noteOf('private_membership_pending', 'warning', 'team', {
        identifier: person?.name ?? userId,
        data: { userId },
      }),
    );
  }

  return done('team', item, ctx, {
    team: item.externalId,
    notes,
    fields: {
      key: info.key,
      name: info.name,
      private: info.private,
      timezone,
      cyclesEnabled: p.cyclesEnabled === true,
      cycleWeeks,
      cycleStartWeekday,
      cycleStartMinute,
      cycleUpcoming,
      triageEnabled: p.triageEnabled === true,
      estimateScale,
      movingFrom: 'linear',
    },
    sets: { members: info.members },
  });
}

const COLOR = /^#[0-9a-fA-F]{6}$/;
const colorOf = (value: unknown, fallback: string): string =>
  typeof value === 'string' && COLOR.test(value) ? value.toLowerCase() : fallback;

export function mapState(item: SourceItem, ctx: MapContext): Mapped {
  const info = ctx.states.get(item.externalId);
  const team = teamOf(ctx, info?.teamExternalId ?? item.teamExternalId);
  if (!info || !team)
    return skipped(
      'state',
      item,
      item.teamExternalId,
      'reference_skipped',
      'info',
      str(item.payload.name),
      { field: 'team' },
    );
  const notes: ImportNote[] = [];
  if (item.payload.type === 'duplicate') {
    notes.push(
      noteOf('state_type_mapped', 'info', 'state', {
        identifier: info.name,
        data: { from: 'duplicate', to: 'canceled' },
      }),
    );
  } else if (
    !['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'].includes(
      str(item.payload.type),
    )
  ) {
    notes.push(
      noteOf('unknown_value', 'warning', 'state', {
        identifier: info.name,
        data: { field: 'type', value: str(item.payload.type) },
      }),
    );
  }
  return done('state', item, ctx, {
    team: team.externalId,
    notes,
    fields: {
      teamId: team.id,
      name: info.name,
      type: info.type,
      position: info.position,
      color: colorOf(item.payload.color, '#94a3b8'),
      archivedAt: isoOrNull(item.payload.archivedAt),
    },
  });
}

export function mapLabel(item: SourceItem, ctx: MapContext): Mapped {
  const info = ctx.labels.get(item.externalId);
  if (!info)
    return skipped(
      'label',
      item,
      item.teamExternalId,
      'unknown_value',
      'warning',
      str(item.payload.name),
      { field: 'label' },
    );
  const scope = info.teamExternalId;
  const team = scope === null ? null : teamOf(ctx, scope);
  if (scope !== null && !team)
    return skipped('label', item, scope, 'reference_skipped', 'info', info.name, { field: 'team' });
  if (info.skipped) {
    return skipped('label', item, scope, 'label_group_multi', 'info', info.name);
  }
  const notes: ImportNote[] = [];
  if (info.name !== cleanName(item.payload.name)) {
    notes.push(
      noteOf('value_shortened', 'info', 'label', {
        identifier: info.name,
        data: { field: 'name', renamed: true },
      }),
    );
  }
  return done('label', item, ctx, {
    team: scope,
    notes,
    fields: {
      teamId: team?.id ?? null,
      parentId: info.parentId,
      name: info.name,
      color: colorOf(item.payload.color, '#94a3b8'),
      isGroup: info.isGroup,
      archivedAt: isoOrNull(item.payload.archivedAt),
    },
  });
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const whole = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
};

export function mapCycle(item: SourceItem, ctx: MapContext): Mapped {
  const info = ctx.cycles.get(item.externalId);
  const team = teamOf(ctx, info?.teamExternalId ?? item.teamExternalId);
  const p = item.payload;
  if (!info || !team)
    return skipped(
      'cycle',
      item,
      item.teamExternalId,
      'reference_skipped',
      'info',
      `#${Number(p.number) || ''}`,
      { field: 'team' },
    );
  const notes: ImportNote[] = [];
  const startsAt = info.startsAt;
  let endsAt =
    isoOrNull(p.endsAt) ?? new Date(Date.parse(startsAt) + 14 * 86_400_000).toISOString();
  if (Date.parse(endsAt) <= Date.parse(startsAt))
    endsAt = new Date(Date.parse(startsAt) + 60_000).toISOString();
  const now = ctx.now.getTime();
  const startedAt = Date.parse(startsAt) <= now ? startsAt : null;
  const completedAt = isoOrNull(p.completedAt) ?? (Date.parse(endsAt) <= now ? endsAt : null);
  const history = (name: string): unknown[] =>
    Array.isArray(p[name]) ? (p[name] as unknown[]) : [];
  const [count, completedCount, points, completedPoints] = [
    history('issueCountHistory'),
    history('completedIssueCountHistory'),
    history('scopeHistory'),
    history('completedScopeHistory'),
  ];
  const length = Math.min(
    Math.max(count.length, completedCount.length, points.length, completedPoints.length),
    400,
  );
  const first = localDay(new Date(startsAt), team.timezone);
  const days = Array.from({ length }, (_, i) => ({
    day: addDays(first, i),
    scopeCount: whole(count[i]),
    scopePoints: whole(points[i]),
    completedCount: whole(completedCount[i]),
    completedPoints: whole(completedPoints[i]),
  }));
  const name = cleanName(p.name)
    ? nameOf(p.name, LIMITS.cycleName, 'name', 'cycle', '', notes)
    : null;
  return done('cycle', item, ctx, {
    team: team.externalId,
    notes,
    fields: {
      teamId: team.id,
      number: info.number,
      name,
      startsAt,
      endsAt,
      timezone: team.timezone,
      startedAt,
      completedAt,
      days,
    },
  });
}

// ---------------------------------------------------------------- issues

export type IssueFields = {
  place: { teamId: string; number: number };
  title: string;
  description: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  state: {
    stateId: string;
    startedAt: string | null;
    completedAt: string | null;
    canceledAt: string | null;
  };
  project: { projectId: string | null; milestoneId: string | null };
  cycleId: string | null;
};

/** The issue a reference points at, when it is one of the imported ones. */
function issueRef(ctx: MapContext, externalId: string | null) {
  const issue = externalId ? ctx.issues.get(externalId) : undefined;
  const team = issue ? teamOf(ctx, issue.teamExternalId) : null;
  return issue && team ? { ...issue, team } : null;
}

/** The text of an issue before it is cut to fit: a title that was cut is kept whole as its first line. */
function issueComposed(
  item: SourceItem,
  ctx: MapContext,
  owner: FileOwner,
  author: Author,
  rawTitle: string,
  titleCut: boolean,
): Composed {
  const composed = composeText('issue', item, ctx, owner, author);
  return titleCut ? { ...composed, text: `${rawTitle}\n\n${composed.text}`.trimEnd() } : composed;
}

export function mapIssue(
  item: SourceItem,
  ctx: MapContext,
): Mapped<IssueFields> | { skip: ImportNote } {
  const p = item.payload;
  const teamExt = item.teamExternalId ?? idOf(p.team);
  const team = teamOf(ctx, teamExt);
  const identifier = str(p.identifier);
  if (!team)
    return skipped('issue', item, teamExt, 'reference_skipped', 'info', identifier, {
      field: 'team',
    });
  const notes: ImportNote[] = [];
  const note = (
    code: ImportNote['code'],
    severity: ImportNote['severity'],
    data: ImportNote['data'],
  ) => notes.push(noteOf(code, severity, 'issue', { identifier, data }));

  const author = authorOf(ctx, p.creator, p);
  // Title: cleaned, and a cut title is kept whole as the first line of the text.
  const rawTitle = cleanName(p.title) || identifier || 'Untitled';
  const cutTitle = cutChars(rawTitle, LIMITS.issueTitle);
  if (cutTitle.cut)
    note('value_shortened', 'warning', {
      field: 'title',
      from: charLength(rawTitle),
      to: LIMITS.issueTitle,
    });
  const owner = ownerOf('issue', item, ctx);
  const withTitle = issueComposed(item, ctx, owner, author, rawTitle, cutTitle.cut);
  const description = fit(withTitle, LIMITS.issueDescription, 'description', owner, ctx, 'issue');
  for (const n of description.notes) notes.push({ ...n, identifier });

  // The state; one that is not there falls back to the first of the team, and says so.
  let state = ctx.states.get(idOf(p.state) ?? '');
  if (!state || state.teamExternalId !== team.externalId) {
    const fallback = [...ctx.states.values()]
      .filter((s) => s.teamExternalId === team.externalId)
      .sort((a, b) => a.position - b.position)[0];
    if (fallback) note('unknown_value', 'warning', { field: 'state' });
    state = fallback;
  }
  if (!state)
    return skipped('issue', item, team.externalId, 'reference_skipped', 'info', identifier, {
      field: 'state',
    });

  const parentRef = idOf(p.parent);
  const parent = parentRef ? issueRef(ctx, parentRef) : null;
  if (parentRef && !parent) note('reference_skipped', 'warning', { field: 'parent' });

  const cycleRef = idOf(p.cycle);
  const cycle = cycleRef ? ctx.cycles.get(cycleRef) : undefined;
  if (cycleRef && (!cycle || cycle.teamExternalId !== team.externalId))
    note('reference_skipped', 'warning', { field: 'cycle' });

  const projectRef = idOf(p.project);
  const project = projectRef ? ctx.projects.get(projectRef) : undefined;
  if (projectRef && !project) note('reference_skipped', 'warning', { field: 'project' });
  const milestoneRef = idOf(p.projectMilestone);
  const milestone = milestoneRef ? ctx.milestones.get(milestoneRef) : undefined;
  const milestoneOk = !!milestone && !!project && milestone.projectExternalId === projectRef;
  if (milestoneRef && !milestoneOk) note('reference_skipped', 'warning', { field: 'milestone' });

  let estimate: number | null = null;
  if (typeof p.estimate === 'number' && Number.isFinite(p.estimate)) {
    estimate = clamp(Math.round(p.estimate), 0, 64);
    if (estimate !== p.estimate)
      note('estimate_rounded', 'info', { from: p.estimate, to: estimate });
  }
  const priority = typeof p.priority === 'number' ? clamp(Math.round(p.priority), 0, 4) : 0;

  const labelIds: string[] = [];
  for (const ref of Array.isArray(p.labelIds) ? (p.labelIds as unknown[]) : []) {
    const label = typeof ref === 'string' ? ctx.labels.get(ref) : undefined;
    if (!label || label.skipped || label.isGroup) {
      if (label && !label.skipped) note('reference_skipped', 'info', { field: 'label' });
      continue;
    }
    if (label.teamExternalId !== null && label.teamExternalId !== team.externalId) {
      note('reference_skipped', 'warning', { field: 'label' });
      continue;
    }
    labelIds.push(label.id);
  }

  const subscribers: string[] = [];
  for (const ref of nodesOf(p.subscribers)) {
    const memberId = personOf(ctx, ref);
    if (memberId && team.viewers.has(memberId)) subscribers.push(memberId);
  }

  return done('issue', item, ctx, {
    team: team.externalId,
    url: str(p.url),
    notes,
    files: description.files,
    sets: { labels: sortedUnique(labelIds), subscribers: sortedUnique(subscribers) },
    fields: {
      place: {
        teamId: team.id,
        number: Math.round(Number(p.number) || Number(/-(\d+)$/.exec(identifier)?.[1]) || 0),
      },
      title: cutTitle.text,
      description: description.text,
      priority,
      estimate,
      dueDate: dayOrNull(p.dueDate),
      assigneeId: personOf(ctx, p.assignee),
      creatorId: author.plan.memberId,
      parentId: parent?.id ?? null,
      sortOrder: typeof p.sortOrder === 'number' && Number.isFinite(p.sortOrder) ? p.sortOrder : 0,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      updatedAt: isoOrNull(p.updatedAt) ?? isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      archivedAt:
        isoOrNull(p.archivedAt) ??
        (p.trashed === true ? (isoOrNull(p.updatedAt) ?? ctx.now.toISOString()) : null),
      state: {
        stateId: state.id,
        startedAt: isoOrNull(p.startedAt),
        completedAt: isoOrNull(p.completedAt),
        canceledAt: isoOrNull(p.canceledAt),
      },
      project: {
        projectId: project?.id ?? null,
        milestoneId: milestoneOk ? (milestone as { id: string }).id : null,
      },
      cycleId: cycle && cycle.teamExternalId === team.externalId ? cycle.id : null,
    },
  });
}

export type ActivityRow = {
  teamId: string;
  issueId: string;
  type: 'issue.imported';
  client: 'import';
  createdAt: string;
  toValue: {
    source: 'Linear';
    identifier: string;
    url: string | null;
    createdAt: string | null;
    author: string | null;
    previousIdentifiers: string[];
    states: { name: string; from: string | null; to: string | null }[];
  };
};

/** The one line of history an issue gets when it comes over: where it came from, and the states it went through. */
export function mapIssueActivity(item: SourceItem, ctx: MapContext): ActivityRow | null {
  const ref = issueRef(ctx, item.externalId);
  if (!ref) return null;
  const p = item.payload;
  const author = authorOf(ctx, p.creator, p);
  const spans = nodesOf(p.stateHistory).slice(-20);
  const states = spans.map((span) => ({
    name: ctx.states.get(str(span.stateId))?.name ?? 'Unknown',
    from: isoOrNull(span.startedAt),
    to: isoOrNull(span.endedAt),
  }));
  return {
    teamId: ref.team.id,
    issueId: ref.id,
    type: 'issue.imported',
    client: 'import',
    createdAt: ctx.now.toISOString(),
    toValue: {
      source: 'Linear',
      identifier: ref.identifier,
      url: typeof p.url === 'string' ? p.url : null,
      createdAt: isoOrNull(p.createdAt),
      author: author.name ?? author.plan.name,
      previousIdentifiers: Array.isArray(p.previousIdentifiers)
        ? (p.previousIdentifiers as unknown[]).map(String)
        : [],
      states,
    },
  };
}

// ---------------------------------------------------------------- relations, comments, links

export function mapRelation(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const from = issueRef(ctx, idOf(p.issue));
  const to = issueRef(ctx, idOf(p.relatedIssue));
  const teamExt = item.teamExternalId ?? idOf(p.issue?.team);
  if (!from || !to)
    return skipped('relation', item, teamExt, 'reference_skipped', 'warning', item.externalId, {
      field: 'issue',
    });
  const type = str(p.type);
  const known = ['blocks', 'duplicate', 'related', 'similar'].includes(type);
  const a = idOf(p.issue) as string;
  const b = idOf(p.relatedIssue) as string;
  if (!known)
    return skipped(
      'relation',
      item,
      from.team.externalId,
      'unknown_value',
      'warning',
      item.externalId,
      { field: 'type', value: type },
    );
  const kind = type === 'similar' ? 'related' : (type as 'blocks' | 'duplicate' | 'related');
  const key = relationKeyOf(type, a, b);
  if (ctx.relationOwner.get(key) !== item.externalId) {
    return skipped(
      'relation',
      item,
      from.team.externalId,
      'not_imported',
      'info',
      // Across two teams the line names its own issue only: somebody who sees one team must not learn the number of
      // an issue of a team they do not see.
      from.team.externalId === to.team.externalId
        ? `${from.identifier} ${kind} ${to.identifier}`
        : from.identifier,
      { what: 'relation_pair' },
    );
  }
  let [first, second] = [from, to];
  if (kind === 'related' && second.id < first.id) [first, second] = [second, first];
  return done('relation', item, ctx, {
    team: first.team.externalId,
    fields: {
      teamId: first.team.id,
      issueId: first.id,
      relatedTeamId: second.team.id,
      relatedIssueId: second.id,
      type: kind,
      createdBy: ctx.linearAuthor.memberId,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
    },
  });
}

function relationKeyOf(type: string, a: string, b: string): string {
  if (type === 'blocks') return `blocks|${a}|${b}`;
  const kind = type === 'duplicate' ? 'duplicate' : 'related';
  return a < b ? `${kind}|${a}|${b}` : `${kind}|${b}|${a}`;
}

/** Emoji of the source by name, for the ones the product here does not offer. */
const EMOJI_NAMES: Record<string, string> = {
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  smile: '😄',
  smiley: '😃',
  grinning: '😀',
  laughing: '😆',
  tada: '🎉',
  confused: '😕',
  heart: '❤️',
  rocket: '🚀',
  eyes: '👀',
  fire: '🔥',
  '100': '💯',
  clap: '👏',
  pray: '🙏',
  thinking_face: '🤔',
  thinking: '🤔',
  joy: '😂',
  wave: '👋',
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  x: '❌',
  warning: '⚠️',
  ok_hand: '👌',
  muscle: '💪',
  raised_hands: '🙌',
  sob: '😭',
  heart_eyes: '😍',
  sparkles: '✨',
  bug: '🐛',
  hourglass: '⏳',
  star: '⭐',
  trophy: '🏆',
  party: '🥳',
  partying_face: '🥳',
  cry: '😢',
  open_mouth: '😮',
};
const PICTOGRAPH =
  /^(?:\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?)(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?)*$/u;

function reactionsOf(
  ctx: MapContext,
  list: unknown,
): { reactions: Record<string, string[]>; dropped: number } {
  const reactions: Record<string, Set<string>> = {};
  let dropped = 0;
  for (const raw of Array.isArray(list) ? (list as Rec[]) : []) {
    const name = str(raw.emoji);
    const sign =
      EMOJI_NAMES[name.replace(/^:|:$/g, '').toLowerCase()] ??
      (PICTOGRAPH.test(name) ? name : null);
    const member = personOf(ctx, raw.user);
    if (!sign || !member) {
      dropped++;
      continue;
    }
    const set = reactions[sign] ?? new Set<string>();
    set.add(member);
    reactions[sign] = set;
  }
  return {
    reactions: Object.fromEntries(
      Object.keys(reactions)
        .sort()
        .map((k) => [k, [...(reactions[k] as Set<string>)].sort()]),
    ),
    dropped,
  };
}

export type CommentFields = {
  teamId: string;
  issueId: string;
  parentId: string | null;
  authorId: string;
  body: string;
  reactions: Record<string, string[]>;
  createdAt: string;
  editedAt: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  deletedAt: null;
};

export function mapComment(item: SourceItem, ctx: MapContext): Mapped | { skip: ImportNote } {
  const p = item.payload;
  const issueExt = idOf(p.issue) ?? idOf(p.documentContent?.issue);
  if (!issueExt) {
    // On a project, an update, a document or an initiative: it is written under that text.
    const team = teamOfText(ctx, p);
    return skipped('comment', item, team, 'moved_into_text', 'info', item.externalId);
  }
  const ref = issueRef(ctx, issueExt);
  if (!ref)
    return skipped(
      'comment',
      item,
      item.teamExternalId,
      'reference_skipped',
      'info',
      item.externalId,
      { field: 'issue' },
    );
  const notes: ImportNote[] = [];
  const author = authorOf(ctx, p.user, p);
  const owner = ownerOf('comment', item, ctx, issueExt);
  const composed = composeText('comment', item, ctx, owner, author);
  const body = fit(composed, LIMITS.comment, 'body', owner, ctx, 'comment');
  notes.push(...body.notes.map((n) => ({ ...n, identifier: ref.identifier })));
  const { reactions, dropped } = reactionsOf(ctx, p.reactions);
  if (dropped > 0)
    notes.push(
      noteOf('reaction_dropped', 'info', 'comment', {
        identifier: ref.identifier,
        data: { count: dropped },
      }),
    );
  const parentRef = idOf(p.parent);
  const parentOk = parentRef !== null && ctx.commentExists(parentRef);
  if (parentRef && !parentOk)
    notes.push(
      noteOf('reference_skipped', 'warning', 'comment', {
        identifier: ref.identifier,
        data: { field: 'parent' },
      }),
    );
  const resolvedAt = parentRef ? null : isoOrNull(p.resolvedAt);
  const resolvedBy = resolvedAt
    ? (personOf(ctx, p.resolvingUser) ?? ctx.linearAuthor.memberId)
    : null;
  return done('comment', item, ctx, {
    team: ref.team.externalId,
    url: str(p.url),
    notes,
    files: body.files,
    fields: {
      teamId: ref.team.id,
      issueId: ref.id,
      parentId: parentOk ? importedId(ctx.workspaceId, 'comment', parentRef as string) : null,
      authorId: author.plan.memberId,
      body: body.text,
      reactions,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      editedAt: isoOrNull(p.editedAt),
      resolvedAt,
      resolvedBy,
      deletedAt: null,
    },
  });
}

/** The team a comment on a project, update, document or initiative is filed under in the report. */
function teamOfText(ctx: MapContext, p: Rec): string | null {
  const project = idOf(p.project) ?? idOf(p.projectUpdate);
  if (project && ctx.projects.has(project))
    return scopeOf(ctx, ctx.projects.get(project)?.teamExternalIds ?? []);
  const doc = idOf(p.documentContent?.document);
  const docTeam = p.documentContent?.document?.team;
  if (doc) return idOf(docTeam);
  return null;
}

export function mapLink(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const ref = issueRef(ctx, idOf(p.issue));
  if (!ref)
    return skipped(
      'link',
      item,
      item.teamExternalId,
      'reference_skipped',
      'info',
      item.externalId,
      { field: 'issue' },
    );
  const notes: ImportNote[] = [];
  const url = str(p.url).trim();
  if (!/^https?:\/\//i.test(url) || url.length > LIMITS.linkUrl) {
    return skipped('link', item, ref.team.externalId, 'unknown_value', 'warning', ref.identifier, {
      field: 'url',
    });
  }
  const files: FileRef[] = [];
  let finalUrl = url;
  const m = /^(https?):\/\/([^/?#@\s]+)(\/[^?#\s]*)/.exec(url);
  if (m && ctx.fileHosts.includes(m[2] as string)) {
    // A file uploaded to the source: the link keeps pointing there until the copy has arrived.
    const sourceKey = `${m[1]}://${m[2]}${m[3]}`;
    const owner: FileOwner = { type: 'issue', externalId: idOf(p.issue) as string, id: ref.id };
    const fileId = embeddedFileId(ctx.workspaceId, owner, sourceKey);
    files.push({ id: fileId, sourceKey, ownerType: owner.type, ownerId: ref.id });
    finalUrl = sourceKey;
  }
  const title = cleanName(p.title)
    ? nameOf(p.title, LIMITS.linkTitle, 'title', 'link', '', notes)
    : null;
  return done('link', item, ctx, {
    team: ref.team.externalId,
    notes: notes.map((n) => ({ ...n, identifier: ref.identifier })),
    files,
    fields: {
      teamId: ref.team.id,
      issueId: ref.id,
      url: finalUrl,
      title,
      createdBy: authorOf(ctx, p.creator, { ...p, externalUser: p.externalUserCreator }).plan
        .memberId,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
    },
  });
}

// ---------------------------------------------------------------- projects and what hangs on them

const PROJECT_STATUS = new Set([
  'backlog',
  'planned',
  'started',
  'paused',
  'completed',
  'canceled',
]);
const HEALTH: Record<string, 'on_track' | 'at_risk' | 'off_track'> = {
  onTrack: 'on_track',
  atRisk: 'at_risk',
  offTrack: 'off_track',
};
const EMOJI = /^\p{Extended_Pictographic}/u;

export function mapProject(item: SourceItem, ctx: MapContext): Mapped {
  const info = ctx.projects.get(item.externalId);
  const p = item.payload;
  const teamExts = (info?.teamExternalIds ?? []).filter((t) => teamOf(ctx, t));
  if (!info || teamExts.length === 0) {
    return skipped(
      'project',
      item,
      scopeOf(ctx, info?.teamExternalIds ?? []),
      'reference_skipped',
      'info',
      str(p.name),
      { field: 'team' },
    );
  }
  const scope = scopeOf(ctx, teamExts);
  const notes: ImportNote[] = [];
  const name = nameOf(p.name, LIMITS.projectName, 'name', 'project', 'Project', notes);
  const summary = cutChars(cleanName(p.description), LIMITS.projectSummary);
  if (summary.cut)
    notes.push(
      noteOf('value_shortened', 'warning', 'project', {
        identifier: name,
        data: { field: 'summary', to: LIMITS.projectSummary },
      }),
    );
  const owner = ownerOf('project', item, ctx);
  const content = fit(
    composeText('project', item, ctx, owner),
    LIMITS.projectContent,
    'content',
    owner,
    ctx,
    'project',
  );
  notes.push(...content.notes.map((n) => ({ ...n, identifier: name })));
  const status = PROJECT_STATUS.has(str(p.status?.type)) ? str(p.status?.type) : 'backlog';
  if (!PROJECT_STATUS.has(str(p.status?.type)))
    notes.push(
      noteOf('unknown_value', 'warning', 'project', {
        identifier: name,
        data: { field: 'status', value: str(p.status?.type) },
      }),
    );
  const start = dayOrNull(p.startDate);
  let target = dayOrNull(p.targetDate);
  if (start && target && target < start) {
    notes.push(
      noteOf('unknown_value', 'warning', 'project', {
        identifier: name,
        data: { field: 'targetDate', reason: 'before_start' },
      }),
    );
    target = null;
  }
  const lead = personOf(ctx, p.lead);
  const members = sortedUnique(
    nodesOf(p.members)
      .map((m) => personOf(ctx, m))
      .filter((m): m is string => !!m && m !== lead),
  );
  const health = ctx.projectHealth.get(item.externalId);
  const icon =
    typeof p.icon === 'string' && EMOJI.test(p.icon) && charLength(p.icon) <= 32 ? p.icon : null;
  return done('project', item, ctx, {
    team: scope,
    url: str(p.url),
    notes,
    files: content.files,
    sets: {
      teams: sortedUnique(teamExts.map((t) => (ctx.teams.get(t) as TeamInfo).id)),
      members,
    },
    fields: {
      name,
      icon,
      summary: summary.text,
      content: content.text,
      leadId: lead,
      status,
      startDate: start,
      targetDate: target,
      health: health ? (HEALTH[health.health] ?? null) : null,
      healthAt: health && HEALTH[health.health] ? isoOrNull(health.at) : null,
      createdBy: authorOf(ctx, p.creator, p).plan.memberId,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      updatedAt: isoOrNull(p.updatedAt) ?? isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      archivedAt:
        isoOrNull(p.archivedAt) ??
        (p.trashed === true ? (isoOrNull(p.updatedAt) ?? ctx.now.toISOString()) : null),
    },
  });
}

export function mapMilestone(item: SourceItem, ctx: MapContext): Mapped {
  const info = ctx.milestones.get(item.externalId);
  const project = info ? ctx.projects.get(info.projectExternalId) : undefined;
  const p = item.payload;
  const scope = scopeOf(ctx, project?.teamExternalIds ?? []);
  if (!info || !project || project.teamExternalIds.length === 0) {
    return skipped('milestone', item, scope, 'reference_skipped', 'info', str(p.name), {
      field: 'project',
    });
  }
  const notes: ImportNote[] = [];
  const name = nameOf(p.name, LIMITS.milestoneName, 'name', 'milestone', 'Milestone', notes);
  const owner: FileOwner = { type: 'project', externalId: info.projectExternalId, id: project.id };
  const text = fit(
    composeText('milestone', item, ctx, owner),
    LIMITS.milestoneDescription,
    'description',
    owner,
    ctx,
    'milestone',
    false,
  );
  notes.push(...text.notes.map((n) => ({ ...n, identifier: name })));
  return done('milestone', item, ctx, {
    team: scope,
    notes,
    fields: {
      projectId: project.id,
      name,
      description: text.text,
      targetDate: dayOrNull(p.targetDate),
      sortOrder: typeof p.sortOrder === 'number' && Number.isFinite(p.sortOrder) ? p.sortOrder : 0,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      updatedAt: isoOrNull(p.updatedAt) ?? ctx.now.toISOString(),
    },
  });
}

export function mapProjectUpdate(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const projectExt = idOf(p.project);
  const project = projectExt ? ctx.projects.get(projectExt) : undefined;
  const scope = scopeOf(ctx, project?.teamExternalIds ?? []);
  if (!project || project.teamExternalIds.length === 0) {
    return skipped('project_update', item, scope, 'reference_skipped', 'info', item.externalId, {
      field: 'project',
    });
  }
  const notes: ImportNote[] = [];
  const author = authorOf(ctx, p.user, p);
  const owner = ownerOf('project_update', item, ctx);
  const body = fit(
    composeText('project_update', item, ctx, owner, author),
    LIMITS.projectUpdate,
    'body',
    owner,
    ctx,
    'project_update',
  );
  notes.push(...body.notes.map((n) => ({ ...n, identifier: project.name })));
  let health = HEALTH[str(p.health)];
  if (!health) {
    health = 'on_track';
    notes.push(
      noteOf('unknown_value', 'warning', 'project_update', {
        identifier: project.name,
        data: { field: 'health', value: str(p.health) },
      }),
    );
  }
  return done('project_update', item, ctx, {
    team: scope,
    url: str(p.url),
    notes,
    files: body.files,
    fields: {
      projectId: project.id,
      authorId: author.plan.memberId,
      health,
      body: body.text,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      editedAt: isoOrNull(p.editedAt),
      deletedAt: null,
    },
  });
}

export function mapInitiative(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const leadTeam = idOf(p.leadTeam);
  const name = cleanName(p.name) || 'Initiative';
  const status = ctx.initiatives.get(item.externalId);
  // Only the exact value "public" is public. A name goes into a note only when the note can be filtered on a team.
  const shown = leadTeam ? name : null;
  if (!status || status.unknownVisibility) {
    return skipped('initiative', item, leadTeam, 'unknown_value', 'warning', shown, {
      field: 'visibility',
    });
  }
  if (!status.visible) {
    return skipped('initiative', item, leadTeam, 'private_initiative_skipped', 'warning', shown, {
      visibility: str(p.visibility),
    });
  }
  const notes: ImportNote[] = [];
  const shortName = nameOf(
    p.name,
    LIMITS.initiativeName,
    'name',
    'initiative',
    'Initiative',
    notes,
  );
  const owner = ownerOf('initiative', item, ctx);
  const text = fit(
    composeText('initiative', item, ctx, owner),
    LIMITS.initiativeDescription,
    'description',
    owner,
    ctx,
    'initiative',
  );
  notes.push(...text.notes.map((n) => ({ ...n, identifier: shortName })));
  const projects = (ctx.initiativeProjects.get(item.externalId) ?? [])
    .map((id) => ctx.projects.get(id))
    .filter((pr): pr is NonNullable<typeof pr> => !!pr && pr.teamExternalIds.length > 0)
    .map((pr) => pr.id);
  return done('initiative', item, ctx, {
    team: leadTeam,
    url: str(p.url),
    notes,
    files: text.files,
    sets: { projects: sortedUnique(projects) },
    fields: {
      name: shortName,
      description: text.text,
      ownerId: personOf(ctx, p.owner),
      targetDate: dayOrNull(p.targetDate),
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      updatedAt: isoOrNull(p.updatedAt) ?? ctx.now.toISOString(),
      archivedAt:
        isoOrNull(p.archivedAt) ??
        (p.trashed === true ? (isoOrNull(p.updatedAt) ?? ctx.now.toISOString()) : null),
    },
  });
}

/** `Parent / Page` for a page that has parents; a loop in the source stops at the first repeat. */
function documentTitle(ctx: MapContext, externalId: string): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let current: string | null = externalId;
  while (current && !seen.has(current) && parts.length < 6) {
    seen.add(current);
    const doc = ctx.documents.get(current);
    if (!doc) break;
    parts.unshift(doc.title || 'Untitled');
    current = doc.parentExternalId;
  }
  return parts.join(' / ');
}

export function mapDocument(item: SourceItem, ctx: MapContext): Mapped {
  const p = item.payload;
  const title0 = documentTitle(ctx, item.externalId) || cleanName(p.title) || 'Untitled';
  if (p.personalUser)
    return skipped('document', item, null, 'personal_document_skipped', 'warning', null);
  const notes: ImportNote[] = [];
  const projectRef = idOf(p.project);
  const project = projectRef ? ctx.projects.get(projectRef) : undefined;
  const issue = p.issue ? issueRef(ctx, idOf(p.issue)) : null;

  // Where it lives: its team; else the parent it hangs on (which must come over too); only a document with no
  // parent at all, or one of a public initiative, goes to the team the admin picked for the workspace's documents.
  let teamExt: string | null = idOf(p.team);
  let placed = false;
  const orphaned = (field: string) =>
    skipped('document', item, null, 'reference_skipped', 'warning', null, {
      field,
      workspaceLevel: false,
    });
  if (!teamExt) {
    if (p.project) {
      teamExt = project?.teamExternalIds.find((t) => teamOf(ctx, t)) ?? null;
      if (!teamExt) return orphaned('project');
    } else if (p.issue) {
      if (!issue) return orphaned('issue');
      teamExt = issue.team.externalId;
    } else if (p.cycle) {
      teamExt = ctx.cycles.get(idOf(p.cycle) ?? '')?.teamExternalId ?? null;
      if (!teamOf(ctx, teamExt)) return orphaned('cycle');
    } else {
      const initiativeRef = idOf(p.initiative);
      if (initiativeRef && !ctx.initiatives.get(initiativeRef)?.visible)
        return orphaned('initiative');
      teamExt = ctx.workspaceDocumentsTeam;
      placed = teamExt !== null;
    }
  }
  const team = teamOf(ctx, teamExt);
  if (!team) {
    return skipped('document', item, teamExt, 'reference_skipped', 'warning', title0, {
      field: 'team',
      workspaceLevel: p.isWorkspaceLevel === true,
    });
  }
  if (placed)
    notes.push(
      noteOf('workspace_document_placed', 'info', 'document', {
        identifier: title0,
        data: { teamKey: team.key },
      }),
    );
  const title = nameOf(title0, LIMITS.documentTitle, 'title', 'document', 'Untitled', notes);
  const owner = ownerOf('document', item, ctx);
  const body = fit(
    composeText('document', item, ctx, owner),
    LIMITS.documentBody,
    'body',
    owner,
    ctx,
    'document',
  );
  notes.push(...body.notes.map((n) => ({ ...n, identifier: title })));
  const inProject = project?.teamExternalIds.includes(team.externalId) ? project.id : null;
  if (project && !inProject)
    notes.push(
      noteOf('reference_skipped', 'warning', 'document', {
        identifier: title,
        data: { field: 'project' },
      }),
    );
  const creator = authorOf(ctx, p.creator, p).plan.memberId;
  return done('document', item, ctx, {
    team: team.externalId,
    url: str(p.url),
    notes,
    files: body.files,
    fields: {
      teamId: team.id,
      title,
      body: body.text,
      createdBy: creator,
      updatedBy: p.updatedBy ? authorOf(ctx, p.updatedBy, p).plan.memberId : creator,
      createdAt: isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      updatedAt: isoOrNull(p.updatedAt) ?? isoOrNull(p.createdAt) ?? ctx.now.toISOString(),
      archivedAt:
        isoOrNull(p.archivedAt) ??
        (p.trashed === true ? (isoOrNull(p.updatedAt) ?? ctx.now.toISOString()) : null),
      projectId: inProject,
    },
  });
}
