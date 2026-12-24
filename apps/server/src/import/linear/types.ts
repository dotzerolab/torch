// What we keep of each kind of object read from Linear. All objects are "loose": a field we do not know is kept as it
// came, a missing one is tolerated, and an enum value we do not know stays a string. The staging table holds the
// object as Linear sent it; the mapping decides what it means.
import { z } from 'zod';

const ref = z.looseObject({ id: z.string() });
const maybeRef = ref.nullish();
const text = z.string().nullish();

export const linearNode = z.looseObject({ id: z.string() });
export type LinearNode = z.infer<typeof linearNode>;

const teamRef = z.looseObject({ id: z.string() }).nullish();

export const linearUser = z.looseObject({
  id: z.string(),
  name: text,
  displayName: text,
  email: text,
  active: z.boolean().nullish(),
  admin: z.boolean().nullish(),
  owner: z.boolean().nullish(),
  guest: z.boolean().nullish(),
  app: z.boolean().nullish(),
});
export type LinearUser = z.infer<typeof linearUser>;

export const linearTeam = z.looseObject({
  id: z.string(),
  key: text,
  name: text,
  visibility: text,
  parent: maybeRef,
  retiredAt: text,
  issueCount: z.number().nullish(),
});
export type LinearTeam = z.infer<typeof linearTeam>;

export const linearTeamMembership = z.looseObject({
  id: z.string(),
  owner: z.boolean().nullish(),
  user: maybeRef,
  team: maybeRef,
});

export const linearWorkflowState = z.looseObject({
  id: z.string(),
  name: text,
  type: text,
  team: maybeRef,
});

export const linearIssueLabel = z.looseObject({
  id: z.string(),
  name: text,
  isGroup: z.boolean().nullish(),
  groupType: text,
  team: maybeRef,
  parent: maybeRef,
});

export const linearCycle = z.looseObject({
  id: z.string(),
  number: z.number().nullish(),
  startsAt: text,
  endsAt: text,
  team: maybeRef,
});

export const linearProject = z.looseObject({
  id: z.string(),
  name: text,
  trashed: z.boolean().nullish(),
  teams: z.looseObject({ nodes: z.array(ref) }).nullish(),
});

export const linearMilestone = z.looseObject({ id: z.string(), name: text, project: maybeRef });

export const linearProjectUpdate = z.looseObject({ id: z.string(), body: text, project: maybeRef });

export const linearInitiative = z.looseObject({
  id: z.string(),
  name: text,
  visibility: text,
  leadTeam: maybeRef,
  parentInitiative: maybeRef,
});

export const linearInitiativeUpdate = z.looseObject({
  id: z.string(),
  body: text,
  initiative: maybeRef,
});

export const linearInitiativeToProject = z.looseObject({
  id: z.string(),
  initiative: maybeRef,
  project: maybeRef,
});

export const linearDocument = z.looseObject({
  id: z.string(),
  title: text,
  trashed: z.boolean().nullish(),
  isWorkspaceLevel: z.boolean().nullish(),
  team: maybeRef,
  project: maybeRef,
  initiative: maybeRef,
  personalUser: maybeRef,
  issue: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
});

export const linearIssue = z.looseObject({
  id: z.string(),
  identifier: text,
  number: z.number().nullish(),
  title: text,
  trashed: z.boolean().nullish(),
  team: maybeRef,
  parent: maybeRef,
  subscribers: z
    .looseObject({
      nodes: z.array(ref),
      pageInfo: z
        .looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullable() })
        .nullish(),
    })
    .nullish(),
});
export type LinearIssue = z.infer<typeof linearIssue>;

export const linearIssueRelation = z.looseObject({
  id: z.string(),
  type: text,
  issue: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
  relatedIssue: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
});

export const linearComment = z.looseObject({
  id: z.string(),
  body: text,
  issue: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
  project: maybeRef,
  projectUpdate: maybeRef,
  initiative: maybeRef,
  initiativeUpdate: maybeRef,
  documentContent: z
    .looseObject({
      id: z.string().nullish(),
      issue: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
      document: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
    })
    .nullish(),
});
export type LinearComment = z.infer<typeof linearComment>;

export const linearAttachment = z.looseObject({
  id: z.string(),
  url: text,
  issue: z.looseObject({ id: z.string(), team: teamRef }).nullish(),
});

export const linearCustomView = z.looseObject({ id: z.string(), name: text, team: maybeRef });

export const linearTemplate = z.looseObject({
  id: z.string(),
  name: text,
  type: text,
  team: maybeRef,
});
