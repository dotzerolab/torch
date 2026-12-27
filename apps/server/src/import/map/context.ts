// What every mapping function looks things up in: who is who, the teams and their states, labels and cycles, which issues
// and projects exist, and the texts that go under another text. It is built from the staged objects, one at a time, so a
// run of 20,000 issues never holds more than the small objects and one line per issue (its identifier). Pure.

import type { MemberRole } from '@torch/shared/db/schema';
import { WORKFLOW_STATE_TYPES } from '@torch/shared/db/schema';
import type {
  ImportKind,
  ImportNote,
  ImportOptions,
  StagedKind,
} from '@torch/shared/import-access';
import { isValidTimezone } from '@torch/shared/planning/calendar';
import { importedId } from '../ids.ts';
import { decideField, fingerprint } from '../merge.ts';
import { planTeamMembership, teamViewers } from './exposure.ts';
import { type HereMember, type LinearPerson, planPeople } from './people.ts';
import { cleanName, cutChars } from './text.ts';
import {
  type Appendix,
  type CycleInfo,
  type LabelInfo,
  type MapContext,
  noteOf,
  type ProjectInfo,
  type SourceItem,
  type StateInfo,
  type TeamInfo,
} from './types.ts';

export type HereTeam = {
  id: string;
  key: string;
  /** Still being moved from the source (the import's hold is on). Null: not held, or finished. */
  movingFrom: string | null;
  /** The people in the team now. */
  memberIds: string[];
  /** Whether it is private here now, and what the source said about it at the last run (the base of that field). */
  private: boolean;
  base: Record<string, string | string[]> | null;
  /**
   * Written by the import and not yet published: it is private here only as a placeholder and has no members, whatever
   * the source says. Its visibility and members are decided when it is published, so they are not "what is here".
   */
  unpublished?: boolean;
};

export type ContextInput = {
  workspaceId: string;
  now: Date;
  options: ImportOptions;
  orgUrlKeys: readonly string[];
  fileHosts: readonly string[];
  hereMembers: readonly HereMember[];
  /** Linear user id to member id, from the references left by earlier runs. */
  refs: ReadonlyMap<string, string>;
  hereTeams: readonly HereTeam[];
  /** Whether a comment of the source is staged. Default: the ones added to the builder. */
  commentExists?: (externalId: string) => boolean;
};

export const TEAM_KEY = /^[A-Z][A-Z0-9]{0,6}$/;
const STATE_TYPE_ORDER = new Map(WORKFLOW_STATE_TYPES.map((type, index) => [type, index]));
const MAX_LABEL_NAME = 80;
const MAX_STATE_NAME = 80;
const ONE_MINUTE = 60_000;

const byId = (a: SourceItem, b: SourceItem): number =>
  a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const idOf = (value: unknown): string | null =>
  value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string'
    ? (value as { id: string }).id
    : null;
const nodes = (value: unknown): { id: string }[] =>
  Array.isArray((value as { nodes?: unknown })?.nodes)
    ? (value as { nodes: { id: string }[] }).nodes
    : [];

export function stateTypeOf(type: unknown): {
  type: (typeof WORKFLOW_STATE_TYPES)[number];
  mapped: boolean;
  known: boolean;
} {
  if (type === 'duplicate') return { type: 'canceled', mapped: true, known: true };
  if (typeof type === 'string' && STATE_TYPE_ORDER.has(type as never))
    return { type: type as (typeof WORKFLOW_STATE_TYPES)[number], mapped: false, known: true };
  return { type: 'backlog', mapped: false, known: false };
}

const dateOf = (value: unknown): string => str(value).slice(0, 10);

export class ContextBuilder {
  private readonly users: LinearPerson[] = [];
  private readonly teams: SourceItem[] = [];
  private readonly memberships: SourceItem[] = [];
  private readonly states: SourceItem[] = [];
  private readonly labels: SourceItem[] = [];
  private readonly cycles: SourceItem[] = [];
  private readonly projects: SourceItem[] = [];
  private readonly milestones: SourceItem[] = [];
  private readonly projectUpdates: SourceItem[] = [];
  private readonly initiatives: SourceItem[] = [];
  private readonly initiativeUpdates: SourceItem[] = [];
  private readonly documents: SourceItem[] = [];
  private readonly initiativeProjectItems: SourceItem[] = [];
  private readonly otherComments: SourceItem[] = [];
  private readonly relations: { externalId: string; type: string; a: string; b: string }[] = [];
  private readonly issues = new Map<
    string,
    { id: string; identifier: string; teamExternalId: string }
  >();
  private readonly identifiers = new Map<string, string>();
  private readonly commentIds = new Set<string>();

  private readonly input: ContextInput;
  constructor(input: ContextInput) {
    this.input = input;
  }

  /** One staged object. Kinds that need no lookup (issues' own comments, links, views, templates) are not kept. */
  add(kind: StagedKind, item: SourceItem): void {
    switch (kind) {
      case 'user':
        this.users.push(item.payload as LinearPerson);
        break;
      case 'team':
        this.teams.push(item);
        break;
      case 'membership':
        this.memberships.push(item);
        break;
      case 'state':
        this.states.push(item);
        break;
      case 'label':
        this.labels.push(item);
        break;
      case 'cycle':
        this.cycles.push(item);
        break;
      case 'project':
        this.projects.push(item);
        break;
      case 'milestone':
        this.milestones.push(item);
        break;
      case 'project_update':
        this.projectUpdates.push(item);
        break;
      case 'initiative':
        this.initiatives.push(item);
        break;
      case 'initiative_update':
        this.initiativeUpdates.push(item);
        break;
      case 'initiative_project':
        this.initiativeProjectItems.push(item);
        break;
      case 'document':
        this.documents.push({ ...item, payload: { ...item.payload, content: undefined } });
        break;
      case 'comment': {
        const p = item.payload;
        this.commentIds.add(item.externalId);
        if (!p.issue && !p.documentContent?.issue) this.otherComments.push(item);
        break;
      }
      case 'relation':
        this.addRelation(item);
        break;
      case 'issue':
        this.addIssue(item);
        break;
      default:
        break;
    }
  }

  addIssue(item: SourceItem): void {
    const p = item.payload;
    const team = item.teamExternalId ?? idOf(p.team);
    if (!team) return;
    const identifier = str(p.identifier);
    this.issues.set(item.externalId, {
      id: importedId(this.input.workspaceId, 'issue', item.externalId),
      identifier,
      teamExternalId: team,
    });
    if (identifier) this.identifiers.set(identifier.toUpperCase(), identifier);
    this.previousIdentifiers.set(
      item.externalId,
      Array.isArray(p.previousIdentifiers) ? p.previousIdentifiers.map(String) : [],
    );
  }
  private readonly previousIdentifiers = new Map<string, string[]>();

  private addRelation(item: SourceItem): void {
    const p = item.payload;
    const a = idOf(p.issue);
    const b = idOf(p.relatedIssue);
    if (a && b) this.relations.push({ externalId: item.externalId, type: str(p.type), a, b });
  }

  finish(): MapContext {
    const { workspaceId, options } = this.input;

    // ---- people
    const {
      people,
      fallback,
      notes: peopleNotes,
    } = planPeople({
      workspaceId,
      users: this.users,
      members: this.input.hereMembers,
      refs: this.input.refs,
      overrides: options.emailOverrides,
    });
    const handles = new Map<string, string>();
    for (const user of [...this.users].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const plan = people.get(user.id);
      if (!plan || plan.how === 'service') continue;
      for (const name of [cleanName(user.displayName), cleanName(user.name)]) {
        if (name && !handles.has(name)) handles.set(name, plan.handle);
      }
    }
    const roles = new Map<string, MemberRole>();
    for (const member of this.input.hereMembers)
      if (member.kind === 'person') roles.set(member.id, member.role);
    for (const plan of people.values())
      if (plan.how !== 'service') roles.set(plan.memberId, plan.role);

    // ---- teams
    const hereByKey = new Map(this.input.hereTeams.map((t) => [t.key, t]));
    const hereById = new Map(this.input.hereTeams.map((t) => [t.id, t]));
    const linearMembers = new Map<string, string[]>();
    for (const m of this.memberships) {
      const team = idOf(m.payload.team);
      const user = idOf(m.payload.user);
      if (team && user) linearMembers.set(team, [...(linearMembers.get(team) ?? []), user]);
    }
    const privateIds = new Set(options.privateTeamIds);
    const teams = new Map<string, TeamInfo>();
    for (const item of [...this.teams].sort(byId)) {
      const blockers: ImportNote[] = [];
      const p = item.payload;
      const key = str(p.key);
      const id = importedId(workspaceId, 'team', item.externalId);
      const isPrivate =
        str(p.visibility) !== 'public' || p.private === true || privateIds.has(item.externalId);
      const here = hereById.get(id);
      const taken = hereByKey.get(key);
      let blocked = false;
      if (!TEAM_KEY.test(key)) {
        blocked = true;
        blockers.push(
          noteOf('team_key_invalid', 'blocker', 'team', {
            teamExternalId: item.externalId,
            identifier: key,
            data: { length: key.length },
          }),
        );
      } else if (taken && taken.id !== id) {
        blocked = true;
        blockers.push(
          noteOf('team_key_taken', 'blocker', 'team', {
            teamExternalId: item.externalId,
            identifier: key,
          }),
        );
      } else if (here && here.movingFrom === null) {
        blocked = true;
        blockers.push(
          noteOf('team_finished', 'blocker', 'team', {
            teamExternalId: item.externalId,
            identifier: key,
          }),
        );
      }
      // Privacy is a field like any other: an edit made here between two runs stays. Who sees the team follows what it
      // will be; who may be put in follows the private rule when it is private on either side.
      let effectivePrivate = isPrivate;
      if (here && !here.unpublished) {
        const was = here.base?.private;
        const decision = decideField(
          typeof was === 'string' ? was : undefined,
          fingerprint(isPrivate),
          fingerprint(here.private),
        );
        const keepHere =
          decision === 'keep' || (decision === 'conflict' && options.conflicts === 'keep_local');
        effectivePrivate = keepHere ? here.private : isPrivate;
      }
      const membership = planTeamMembership(
        {
          private:
            isPrivate || (here && !here.unpublished ? here.private : false) || effectivePrivate,
          linearUserIds: linearMembers.get(item.externalId) ?? [],
        },
        people,
      );
      const present = new Set([...membership.members, ...(here?.memberIds ?? [])]);
      const inTeam = new Set(linearMembers.get(item.externalId) ?? []);
      const sees: string[] = [];
      for (const user of this.users) {
        const plan = people.get(user.id);
        if (!plan || plan.how === 'service' || user.active === false) continue;
        const listed = inTeam.has(user.id);
        if (listed || (str(p.visibility) === 'public' && user.guest !== true))
          sees.push(plan.memberId);
      }
      let timezone = str(p.timezone);
      if (!isValidTimezone(timezone)) timezone = 'UTC';
      teams.set(item.externalId, {
        externalId: item.externalId,
        id,
        key,
        name: cutChars(cleanName(p.name) || key || 'Team', 80).text,
        private: isPrivate,
        effectivePrivate,
        timezone,
        blocked,
        blockers,
        members: membership.members,
        pending: membership.pending,
        viewers: teamViewers({ private: effectivePrivate }, [...present], roles),
        linearSees: new Set(sees),
      });
    }

    // ---- states: type order, then the source's own position, renumbered from 0; a second name gets " (2)"
    const states = new Map<string, StateInfo>();
    const byTeam = new Map<string, SourceItem[]>();
    for (const s of this.states) {
      const team = s.teamExternalId ?? idOf(s.payload.team);
      if (team) byTeam.set(team, [...(byTeam.get(team) ?? []), s]);
    }
    for (const [team, list] of byTeam) {
      list.sort((a, b) => {
        const ta = STATE_TYPE_ORDER.get(stateTypeOf(a.payload.type).type) ?? 0;
        const tb = STATE_TYPE_ORDER.get(stateTypeOf(b.payload.type).type) ?? 0;
        return (
          ta - tb || Number(a.payload.position ?? 0) - Number(b.payload.position ?? 0) || byId(a, b)
        );
      });
      const used = new Set<string>();
      list.forEach((s, position) => {
        const base = cutChars(cleanName(s.payload.name) || 'State', MAX_STATE_NAME - 4).text;
        let name = base;
        for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})`;
        used.add(name.toLowerCase());
        states.set(s.externalId, {
          id: importedId(workspaceId, 'state', s.externalId),
          teamExternalId: team,
          name,
          type: stateTypeOf(s.payload.type).type,
          position,
        });
      });
    }

    // ---- labels: the same name twice in one scope becomes "Group: Name", then " (2)"
    const labels = new Map<string, LabelInfo>();
    const labelItems = new Map(this.labels.map((l) => [l.externalId, l]));
    const scopes = new Map<string, SourceItem[]>();
    for (const l of this.labels) {
      const scope = l.teamExternalId ?? idOf(l.payload.team) ?? '';
      scopes.set(scope, [...(scopes.get(scope) ?? []), l]);
    }
    const multiGroup = (l: SourceItem | undefined): boolean =>
      !!l && l.payload.isGroup === true && l.payload.groupType === 'multiSelect';
    for (const [scope, list] of scopes) {
      list.sort(
        (a, b) => str(a.payload.createdAt).localeCompare(str(b.payload.createdAt)) || byId(a, b),
      );
      const used = new Set<string>();
      for (const l of list) {
        const raw = cleanName(l.payload.name) || 'Label';
        const parentExt = idOf(l.payload.parent);
        const parent = parentExt ? labelItems.get(parentExt) : undefined;
        const skipped = multiGroup(l);
        let name = cutChars(raw, MAX_LABEL_NAME).text;
        if (!skipped) {
          if (used.has(name.toLowerCase()) && parent && !multiGroup(parent)) {
            name = cutChars(`${cleanName(parent.payload.name)}: ${raw}`, MAX_LABEL_NAME - 4).text;
          }
          const base = cutChars(name, MAX_LABEL_NAME - 4).text;
          for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})`;
          used.add(name.toLowerCase());
        }
        labels.set(l.externalId, {
          id: importedId(workspaceId, 'label', l.externalId),
          isGroup: l.payload.isGroup === true && !skipped,
          teamExternalId: scope === '' ? null : scope,
          name,
          parentId:
            parent && !multiGroup(parent)
              ? importedId(workspaceId, 'label', parent.externalId)
              : null,
          skipped,
        });
      }
    }

    // ---- cycles: two starting together in one team are moved apart by a minute
    const cycles = new Map<string, CycleInfo>();
    const cyclesByTeam = new Map<string, SourceItem[]>();
    for (const c of this.cycles) {
      const team = c.teamExternalId ?? idOf(c.payload.team);
      if (team) cyclesByTeam.set(team, [...(cyclesByTeam.get(team) ?? []), c]);
    }
    for (const [team, list] of cyclesByTeam) {
      list.sort(
        (a, b) =>
          str(a.payload.startsAt).localeCompare(str(b.payload.startsAt)) ||
          Number(a.payload.number ?? 0) - Number(b.payload.number ?? 0) ||
          byId(a, b),
      );
      const used = new Set<number>();
      for (const c of list) {
        let start = Date.parse(str(c.payload.startsAt));
        if (Number.isNaN(start)) start = 0;
        while (used.has(start)) start += ONE_MINUTE;
        used.add(start);
        cycles.set(c.externalId, {
          id: importedId(workspaceId, 'cycle', c.externalId),
          teamExternalId: team,
          startsAt: new Date(start).toISOString(),
          number: Number(c.payload.number ?? 0),
        });
      }
    }

    // ---- projects, milestones
    const chosen = options.teamIds;
    const projects = new Map<string, ProjectInfo>();
    for (const p of this.projects) {
      const own = nodes(p.payload.teams).map((t) => t.id);
      projects.set(p.externalId, {
        id: importedId(workspaceId, 'project', p.externalId),
        teamExternalIds: chosen.filter((t) => own.includes(t) && teams.has(t)),
        name: cutChars(cleanName(p.payload.name) || 'Project', 120).text,
      });
    }
    const milestones = new Map<string, { id: string; projectExternalId: string }>();
    for (const m of this.milestones) {
      const project = idOf(m.payload.project);
      if (project)
        milestones.set(m.externalId, {
          id: importedId(workspaceId, 'milestone', m.externalId),
          projectExternalId: project,
        });
    }

    // ---- documents (titles and parents only)
    const documents = new Map<string, { title: string; parentExternalId: string | null }>();
    for (const d of this.documents) {
      documents.set(d.externalId, {
        title: cleanName(d.payload.title),
        parentExternalId: idOf(d.payload.parentDocument),
      });
    }

    // ---- texts that go under another text
    // biome-ignore lint/suspicious/noExplicitAny: a payload as the source sent it, read field by field
    const authorName = (userId: string | null, payload: Record<string, any>): string | null => {
      const person = userId ? people.get(userId) : undefined;
      if (person) return person.name;
      const outside =
        cleanName(payload.botActor?.name) ||
        cleanName(payload.externalUser?.name) ||
        cleanName(payload.externalUser?.displayName);
      return outside || null;
    };
    const appendix = new Map<string, Appendix[]>();
    const push = (key: string, entry: Appendix): void => {
      appendix.set(key, [...(appendix.get(key) ?? []), entry]);
    };
    for (const c of this.otherComments) {
      const p = c.payload;
      const target =
        idOf(p.project) ??
        idOf(p.projectUpdate) ??
        idOf(p.documentContent?.document) ??
        idOf(p.initiative) ??
        idOf(p.initiativeUpdate);
      if (!target || typeof p.body !== 'string') continue;
      push(target, {
        heading: 'Comment',
        at: str(p.createdAt) || null,
        authorName: authorName(idOf(p.user), p),
        text: p.body,
      });
    }
    for (const u of this.initiativeUpdates) {
      const target = idOf(u.payload.initiative);
      if (!target) continue;
      const nested = (appendix.get(u.externalId) ?? []).map((e) => `${e.text}`).join('\n\n');
      const text = [str(u.payload.body), nested].filter(Boolean).join('\n\n');
      push(target, {
        heading: `Update (${str(u.payload.health) || 'no health'})`,
        at: str(u.payload.createdAt) || null,
        authorName: authorName(idOf(u.payload.user), u.payload),
        text,
      });
    }
    for (const list of appendix.values())
      list.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));

    const initiatives = new Map<string, { visible: boolean; unknownVisibility: boolean }>();
    for (const i of this.initiatives) {
      const visibility = str(i.payload.visibility);
      const known = ['public', 'private', 'restricted'].includes(visibility);
      const lead = idOf(i.payload.leadTeam);
      const leadPrivate = lead ? (teams.get(lead)?.effectivePrivate ?? false) : false;
      initiatives.set(i.externalId, {
        visible: visibility === 'public' && !leadPrivate,
        unknownVisibility: !known,
      });
    }
    const projectHealth = new Map<string, { health: string; at: string }>();
    for (const u of this.projectUpdates) {
      const project = idOf(u.payload.project);
      const at = str(u.payload.createdAt);
      const health = str(u.payload.health);
      const seen = project ? projectHealth.get(project) : undefined;
      if (project && health && (!seen || at > seen.at)) projectHealth.set(project, { health, at });
    }
    const initiativeProjects = new Map<string, string[]>();
    for (const j of this.initiativeProjectItems) {
      const initiative = idOf(j.payload.initiative);
      const project = idOf(j.payload.project);
      if (initiative && project)
        initiativeProjects.set(initiative, [
          ...(initiativeProjects.get(initiative) ?? []),
          project,
        ]);
    }

    // ---- relations: one row per pair
    const owner = new Map<string, string>();
    for (const r of [...this.relations].sort((x, y) => (x.externalId < y.externalId ? -1 : 1))) {
      const key = relationKey(r.type, r.a, r.b);
      if (!owner.has(key)) owner.set(key, r.externalId);
    }

    // ---- the previous identifiers lead to the current one
    const identifiers = new Map(this.identifiers);
    for (const [externalId, previous] of this.previousIdentifiers) {
      const current = this.issues.get(externalId)?.identifier;
      if (!current) continue;
      for (const old of previous)
        if (!identifiers.has(old.toUpperCase())) identifiers.set(old.toUpperCase(), current);
    }

    const commentIds = this.commentIds;
    return {
      workspaceId,
      now: this.input.now,
      options,
      orgUrlKeys: this.input.orgUrlKeys,
      fileHosts: this.input.fileHosts,
      people,
      peopleNotes,
      linearAuthor: fallback,
      handles,
      roles,
      teams,
      states,
      labels,
      cycles,
      projects,
      milestones,
      issues: this.issues,
      identifiers,
      documents,
      appendix,
      initiatives,
      projectHealth,
      initiativeProjects,
      relationOwner: owner,
      commentExists: this.input.commentExists ?? ((id) => commentIds.has(id)),
      workspaceDocumentsTeam: options.workspaceDocumentsTeamId,
    };
  }
}

/** The pair a relation stands for: `blocks` has a direction, `related` and `duplicate` hold between two issues either way. */
export function relationKey(type: string, a: string, b: string): string {
  if (type === 'blocks') return `blocks|${a}|${b}`;
  const kind = type === 'duplicate' ? 'duplicate' : 'related';
  return a < b ? `${kind}|${a}|${b}` : `${kind}|${b}|${a}`;
}

export const kindLabel = (kind: ImportKind): string => kind;
export { dateOf };
