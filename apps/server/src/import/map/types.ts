// What the mapping produces and what it needs, in one place. Everything here is plain data: the mapping functions
// are pure, so a test builds a context, calls one and compares the result.
import type { EmbeddedFileOwnerType, MemberRole } from '@torch/shared/db/schema';
import type { ImportKind, ImportNote, ImportOptions } from '@torch/shared/import-access';
import type { PersonPlan } from './people.ts';

/** A staged object as the mapping reads it: where it sits, and the payload as the source sent it. */
export type SourceItem = {
  externalId: string;
  teamExternalId: string | null;
  parentExternalId: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: a payload as the source sent it, read field by field
  payload: Record<string, any>;
};

export type FileRef = {
  id: string;
  sourceKey: string;
  ownerType: EmbeddedFileOwnerType;
  ownerId: string;
};

/**
 * One object ready to be compared with what is here and written. `fields` are the values of the row, named like its
 * columns; a value that must move as one (the state of an issue with its three dates, a project with its milestone,
 * a team with a number) is one field whose value is an object. `sets` are the sorted ids of what hangs on the object
 * (labels, subscribers, members, projects): they are merged, never overwritten.
 */
export type Mapped<F extends Record<string, unknown> = Record<string, unknown>> =
  | {
      kind: ImportKind;
      id: string;
      externalId: string;
      /** The team the object belongs to in the source; every note about it carries it too. */
      teamExternalId: string | null;
      url: string | null;
      fields: F;
      sets: Record<string, string[]>;
      files: FileRef[];
      notes: ImportNote[];
    }
  | { skip: ImportNote };

export type TeamInfo = {
  externalId: string;
  id: string;
  key: string;
  name: string;
  /** What the source says (or the admin chose in the options): the value the rule of the fields decides on. */
  private: boolean;
  /** What it will be here after the decision: an edit made here between two runs stays. Viewers follow this. */
  effectivePrivate: boolean;
  timezone: string;
  /** A blocker keeps the team (and so everything in it) out. */
  blocked: boolean;
  blockers: ImportNote[];
  /** Who the import puts in the team, and the people of the team it cannot put in yet. */
  members: string[];
  pending: string[];
  /** Who sees the team here once the import is done (members, and everybody but guests in a public team). */
  viewers: ReadonlySet<string>;
  /** Who sees the team in the source (by member id here): members, and everybody but guests of a public team. */
  linearSees: ReadonlySet<string>;
};

export type StateInfo = {
  id: string;
  teamExternalId: string;
  name: string;
  type: string;
  position: number;
};
export type LabelInfo = {
  id: string;
  /** A group of the single-select kind: it groups, and is never put on an issue. */
  isGroup: boolean;
  teamExternalId: string | null;
  name: string;
  parentId: string | null;
  skipped: boolean;
};
export type CycleInfo = { id: string; teamExternalId: string; startsAt: string; number: number };
export type ProjectInfo = { id: string; teamExternalIds: string[]; name: string };

export type Appendix = {
  /** What it is, for the heading. */
  heading: string;
  at: string | null;
  authorName: string | null;
  text: string;
};

export type MapContext = {
  workspaceId: string;
  now: Date;
  options: ImportOptions;
  orgUrlKeys: readonly string[];
  fileHosts: readonly string[];
  people: ReadonlyMap<string, PersonPlan>;
  /** Lines of the report about the people: two on one address, a suspended person. */
  peopleNotes: ImportNote[];
  linearAuthor: PersonPlan;
  /** Handles by display name and profile slug, for mentions in texts. */
  handles: ReadonlyMap<string, string>;
  /** The role every person has here, by member id (for who sees a team). */
  roles: ReadonlyMap<string, MemberRole>;
  teams: ReadonlyMap<string, TeamInfo>;
  states: ReadonlyMap<string, StateInfo>;
  labels: ReadonlyMap<string, LabelInfo>;
  cycles: ReadonlyMap<string, CycleInfo>;
  projects: ReadonlyMap<string, ProjectInfo>;
  milestones: ReadonlyMap<string, { id: string; projectExternalId: string }>;
  issues: ReadonlyMap<string, { id: string; identifier: string; teamExternalId: string }>;
  /** An identifier, or an earlier one, to the identifier the issue has now. */
  identifiers: ReadonlyMap<string, string>;
  documents: ReadonlyMap<string, { title: string; parentExternalId: string | null }>;
  /** Text that has no home of its own and goes under the text it belongs to, by the id of that object. */
  appendix: ReadonlyMap<string, Appendix[]>;
  /** Whether an initiative may be imported: public, led by no private team. Missing or unknown visibility is not. */
  initiatives: ReadonlyMap<string, { visible: boolean; unknownVisibility: boolean }>;
  /** The health a project's latest update declared. */
  projectHealth: ReadonlyMap<string, { health: string; at: string }>;
  /** The projects of each initiative, by id in the source. */
  initiativeProjects: ReadonlyMap<string, string[]>;
  /** The relation that stands for each pair of issues (the others are duplicates of it). */
  relationOwner: ReadonlyMap<string, string>;
  /** Whether a comment of the source is staged (a reply needs its parent). */
  commentExists(externalId: string): boolean;
  /** Where the pieces of the workspace that belong to no team go (the admin's pick); null: nowhere. */
  workspaceDocumentsTeam: string | null;
  /** Texts of objects kept whole in the staging table, for the ones that are cut. */
  keyOwnerName?: string;
};

export const noteOf = (
  code: ImportNote['code'],
  severity: ImportNote['severity'],
  kind: ImportKind | null,
  fields: Partial<Pick<ImportNote, 'teamExternalId' | 'identifier' | 'url'>> & {
    data?: ImportNote['data'];
  } = {},
): ImportNote => ({
  code,
  severity,
  kind,
  teamExternalId: fields.teamExternalId ?? null,
  identifier: fields.identifier ?? null,
  url: fields.url ?? null,
  data: fields.data ?? {},
});
