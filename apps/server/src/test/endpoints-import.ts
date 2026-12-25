// The endpoint cases of what an import brings in, spread into `ENDPOINTS` (`endpoints.ts`), the rows of the world they are
// called in, and (in `permissions/http-rows-import.ts`) their hand-written HTTP rows. A file is read by the people who see
// the text it belongs to, so each owner type is called as a person of every role, in the teams that change the answer: a
// public team, the private team (its members only), and the public team with the owner only (nobody below a member).

import {
  document,
  type EmbeddedFileOwnerType,
  embeddedFile,
  initiative,
  project,
  projectTeam,
  projectUpdate,
} from '@torch/shared/db/schema';
import type { Orm } from '../db.ts';
import { importedFileKeyOf } from '../files/keys.ts';
import type { EndpointCase, Ids, Workspace } from './endpoints.ts';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

type Rule = Pick<EndpointCase, 'minRole' | 'alsoAllowed'>;
export type EmbeddedFileKey =
  | 'embeddedIssueFileId'
  | 'embeddedPrivateIssueFileId'
  | 'embeddedOwnerOnlyIssueFileId'
  | 'embeddedDocumentFileId'
  | 'embeddedPrivateDocumentFileId'
  | 'embeddedOwnerOnlyDocumentFileId'
  | 'embeddedProjectFileId'
  | 'embeddedPrivateOnlyProjectFileId'
  | 'embeddedMixedProjectFileId'
  | 'embeddedUpdateFileId'
  | 'embeddedInitiativeFileId';

/** Who sees a public team (everybody: the guest is in it), the private team, and a public team with the owner only. */
const PUBLIC: Rule = { minRole: 'guest' };
const PRIVATE: Rule = { minRole: 'owner', alsoAllowed: ['member'] };
const OWNER_ONLY: Rule = { minRole: 'member' };

const CASES: readonly { key: EmbeddedFileKey; label: string; see: Rule }[] = [
  { key: 'embeddedIssueFileId', label: 'issue, public team', see: PUBLIC },
  { key: 'embeddedPrivateIssueFileId', label: 'issue, private team', see: PRIVATE },
  {
    key: 'embeddedOwnerOnlyIssueFileId',
    label: 'issue, public team with the owner only',
    see: OWNER_ONLY,
  },
  { key: 'embeddedDocumentFileId', label: 'document, public team', see: PUBLIC },
  { key: 'embeddedPrivateDocumentFileId', label: 'document, private team', see: PRIVATE },
  {
    key: 'embeddedOwnerOnlyDocumentFileId',
    label: 'document, public team with the owner only',
    see: OWNER_ONLY,
  },
  { key: 'embeddedProjectFileId', label: 'project, public team', see: PUBLIC },
  { key: 'embeddedPrivateOnlyProjectFileId', label: 'project, private team only', see: PRIVATE },
  // The owner-only public team and the private team: seen through either, so a member through both, an admin through
  // the first, and a guest through neither.
  { key: 'embeddedMixedProjectFileId', label: 'project, mixed teams', see: OWNER_ONLY },
  { key: 'embeddedUpdateFileId', label: 'project update', see: PUBLIC },
  // Everybody but a guest sees an initiative.
  { key: 'embeddedInitiativeFileId', label: 'initiative', see: OWNER_ONLY },
];

export const EMBEDDED_FILE_ENDPOINTS: EndpointCase[] = CASES.map(({ key, label, see }) => ({
  name: `embedded files: read (${label})`,
  method: 'GET',
  path: (ids) => `${api(ids)}/files/${ids[key]}`,
  ...see,
}));

/** The placeholder every embedded file id stands for in a route pattern. */
export const EMBEDDED_FILE_PLACEHOLDERS: Record<EmbeddedFileKey, string> = Object.fromEntries(
  CASES.map(({ key }) => [key, ':fileId']),
) as Record<EmbeddedFileKey, string>;

/** Ids a case that does not use them is given: no row, a well-formed id nobody holds. */
export const EMBEDDED_FILE_UNUSED = (unused: string): Record<EmbeddedFileKey, string> =>
  Object.fromEntries(CASES.map(({ key }) => [key, unused])) as Record<EmbeddedFileKey, string>;

type World = {
  orm: Orm;
  ws: Workspace;
  uid: string;
  needs: ReadonlySet<keyof Ids>;
};

/**
 * The rows of the cases above: one ready file on an object of each kind, new for the attempt, in the team the case names.
 * The objects are made here, so a case needs nothing else of the world. The storage is never read for a signed address.
 */
export async function embeddedFileRows(world: World, ids: Ids): Promise<void> {
  const { orm, ws, uid, needs } = world;
  const { workspaceId, ownerId } = ws;
  let n = 0;

  const file = async (ownerType: EmbeddedFileOwnerType, objectId: string) => {
    const id = crypto.randomUUID();
    n += 1;
    await orm.insert(embeddedFile).values({
      id,
      workspaceId,
      ownerType,
      ownerId: objectId,
      sourceKey: `https://uploads.linear.app/${uid}/${n}.png`,
      fileName: 'photo.png',
      contentType: 'image/png',
      sizeBytes: 10,
      storageKey: importedFileKeyOf(workspaceId, id),
      status: 'ready',
      readyAt: new Date(),
    });
    return id;
  };
  const makeDocument = async (teamId: string) => {
    const [row] = await orm
      .insert(document)
      .values({
        workspaceId,
        teamId,
        title: `Embedded ${uid}`,
        createdBy: ownerId,
        updatedBy: ownerId,
      })
      .returning({ id: document.id });
    if (!row) throw new Error('document insert returned no row');
    return row.id;
  };
  const makeProject = async (teamIds: string[]) => {
    const [row] = await orm
      .insert(project)
      .values({ workspaceId, name: `Embedded ${uid}`, createdBy: ownerId })
      .returning({ id: project.id });
    if (!row) throw new Error('project insert returned no row');
    await orm
      .insert(projectTeam)
      .values(teamIds.map((teamId) => ({ workspaceId, projectId: row.id, teamId })));
    return row.id;
  };

  const issues = [
    ['embeddedIssueFileId', ws.issues.eng],
    ['embeddedPrivateIssueFileId', ws.issues.ops],
    ['embeddedOwnerOnlyIssueFileId', ws.issues.pub],
  ] as const;
  for (const [key, issueId] of issues) {
    if (needs.has(key)) ids[key] = await file('issue', issueId);
  }
  const documents = [
    ['embeddedDocumentFileId', ws.teams.eng],
    ['embeddedPrivateDocumentFileId', ws.teams.ops],
    ['embeddedOwnerOnlyDocumentFileId', ws.teams.pub],
  ] as const;
  for (const [key, teamId] of documents) {
    if (needs.has(key)) ids[key] = await file('document', await makeDocument(teamId));
  }
  if (needs.has('embeddedProjectFileId')) {
    ids.embeddedProjectFileId = await file('project', await makeProject([ws.teams.eng]));
  }
  if (needs.has('embeddedPrivateOnlyProjectFileId')) {
    ids.embeddedPrivateOnlyProjectFileId = await file('project', await makeProject([ws.teams.ops]));
  }
  if (needs.has('embeddedMixedProjectFileId')) {
    ids.embeddedMixedProjectFileId = await file(
      'project',
      await makeProject([ws.teams.pub, ws.teams.ops]),
    );
  }
  if (needs.has('embeddedUpdateFileId')) {
    const projectId = await makeProject([ws.teams.eng]);
    const [row] = await orm
      .insert(projectUpdate)
      .values({
        workspaceId,
        projectId,
        authorId: ownerId,
        health: 'on_track',
        body: `Embedded ${uid}`,
      })
      .returning({ id: projectUpdate.id });
    if (!row) throw new Error('project update insert returned no row');
    ids.embeddedUpdateFileId = await file('project_update', row.id);
  }
  if (needs.has('embeddedInitiativeFileId')) {
    const [row] = await orm
      .insert(initiative)
      .values({ workspaceId, name: `Embedded ${uid}`, ownerId })
      .returning({ id: initiative.id });
    if (!row) throw new Error('initiative insert returned no row');
    ids.embeddedInitiativeFileId = await file('initiative', row.id);
  }
}
