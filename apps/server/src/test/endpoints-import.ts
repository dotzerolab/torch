// The endpoint cases of what an import brings in, spread into `ENDPOINTS` (`endpoints.ts`), the rows of the world they are
// called in, and (in `permissions/http-rows-import.ts`) their hand-written HTTP rows. A file is read by the people who see
// the text it belongs to, so each owner type is called as a person of every role, in the teams that change the answer: a
// public team, the private team (its members only), and the public team with the owner only (nobody below a member).

import {
  document,
  type EmbeddedFileOwnerType,
  embeddedFile,
  importConnection,
  importRun,
  initiative,
  project,
  projectTeam,
  projectUpdate,
  team,
} from '@torch/shared/db/schema';
import type { ImportOptions } from '@torch/shared/import-access';
import { and, eq, sql } from 'drizzle-orm';
import type { Orm } from '../db.ts';
import { importedFileKeyOf } from '../files/keys.ts';
import { optionsHash } from '../import/runs/options-hash.ts';
import { importKeyContext, sealSecret } from '../secrets/box.ts';
import type { SecretsConfig } from '../secrets/config.ts';
import type { EndpointCase, Ids, Workspace } from './endpoints.ts';
import { smallWorld } from './linear/fixtures.ts';
import { type FakeLinear, startFakeLinear } from './linear/server.ts';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

type Rule = Pick<EndpointCase, 'minRole' | 'alsoAllowed'>;
/** Ids of the import routes: a finished dry run of the workspace's open connection, and a team that is being moved. */
export type ImportCaseKey = 'importRunId' | 'importHeldTeamId';

export type EmbeddedFileKey =
  | ImportCaseKey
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

// ---- the import routes: owners and administrators, the rest 403 ----
//
// The world holds one stand-in of the other tool (`startImportWorld`). Every attempt starts from a clean slate in its
// workspace: no run in flight and one open connection with a sealed key (typed by the owner), so a case that connects,
// starts a run or ends the connection leaves nothing behind for the next one.

const ADMIN: Rule = { minRole: 'admin' };
const importState = {
  key: 'not-started',
  secrets: null as SecretsConfig | null,
  fake: null as FakeLinear | null,
};

/** The options every import case uses: the dry run the world makes and the import that follows it say the same. */
export const IMPORT_CASE_OPTIONS: ImportOptions = {
  teamIds: ['team-a'],
  privateTeamIds: [],
  emailOverrides: {},
  workspaceDocumentsTeamId: null,
  conflicts: 'keep_local',
  confirmExposure: false,
};

/** Starts the stand-in of the other tool and the keys of the world; `createWorld` hands both to the app. */
export async function startImportWorld(secrets: SecretsConfig) {
  const fake = await startFakeLinear(smallWorld());
  importState.key = fake.keys.owner;
  importState.secrets = secrets;
  importState.fake = fake;
  return { http: fake.http };
}

export const IMPORT_ENDPOINTS: EndpointCase[] = [
  { name: 'import: state', method: 'GET', path: (ids) => `${api(ids)}/import`, ...ADMIN },
  {
    name: 'import: connect',
    method: 'POST',
    path: (ids) => `${api(ids)}/import/connection`,
    body: () => ({ apiKey: importState.key }),
    ...ADMIN,
  },
  {
    name: 'import: disconnect',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/import/connection`,
    ...ADMIN,
  },
  {
    name: 'import: start a dry run',
    method: 'POST',
    path: (ids) => `${api(ids)}/import/runs`,
    body: () => ({ kind: 'dry_run', options: IMPORT_CASE_OPTIONS }),
    ...ADMIN,
  },
  {
    name: 'import: start an import',
    method: 'POST',
    path: (ids) => `${api(ids)}/import/runs`,
    body: (ids: Ids) => ({
      kind: 'import',
      options: IMPORT_CASE_OPTIONS,
      dryRunId: ids.importRunId,
    }),
    // A dry run of another workspace is as good as none.
    otherIds: { status: 409, error: 'dry_run_needed' },
    ...ADMIN,
  },
  {
    name: 'import: read a run',
    method: 'GET',
    path: (ids) => `${api(ids)}/import/runs/${ids.importRunId}`,
    ...ADMIN,
  },
  {
    name: 'import: read the notes of a run',
    method: 'GET',
    path: (ids) => `${api(ids)}/import/runs/${ids.importRunId}/notes`,
    ...ADMIN,
  },
  {
    name: 'import: cancel a run',
    method: 'POST',
    path: (ids) => `${api(ids)}/import/runs/${ids.importRunId}/cancel`,
    ...ADMIN,
  },
  {
    name: 'import: finish the move of a team',
    method: 'POST',
    path: (ids) => `${api(ids)}/import/finish`,
    body: (ids: Ids) => ({ teamIds: [ids.importHeldTeamId] }),
    ...ADMIN,
  },
];

/** The import cases that hold no id of the workspace but its own: nothing of another workspace to put in them. */
export const IMPORT_WITHOUT_OTHER_IDS = [
  'import: state',
  'import: connect',
  'import: disconnect',
  'import: start a dry run',
];

export const EMBEDDED_FILE_ENDPOINTS: EndpointCase[] = [
  ...CASES.map(({ key, label, see }) => ({
    name: `embedded files: read (${label})`,
    method: 'GET',
    path: (ids: Ids) => `${api(ids)}/files/${ids[key]}`,
    ...see,
  })),
  ...IMPORT_ENDPOINTS,
];

/** The placeholder every embedded file id stands for in a route pattern. */
export const EMBEDDED_FILE_PLACEHOLDERS: Record<EmbeddedFileKey, string> = {
  ...(Object.fromEntries(CASES.map(({ key }) => [key, ':fileId'])) as Record<
    Exclude<EmbeddedFileKey, ImportCaseKey>,
    string
  >),
  importRunId: ':runId',
  importHeldTeamId: ':teamId',
};

/** Ids a case that does not use them is given: no row, a well-formed id nobody holds. */
export const EMBEDDED_FILE_UNUSED = (unused: string): Record<EmbeddedFileKey, string> => ({
  ...(Object.fromEntries(CASES.map(({ key }) => [key, unused])) as Record<
    Exclude<EmbeddedFileKey, ImportCaseKey>,
    string
  >),
  importRunId: unused,
  importHeldTeamId: unused,
});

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
  await importRows(world, ids);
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

/**
 * A clean slate for the import routes in this workspace, and the rows a case asks for: no run in flight, one open
 * connection (the owner's) with a key sealed under the world's master key, a finished dry run on it, a team being moved.
 */
async function importRows(world: World, ids: Ids): Promise<void> {
  const { orm, ws, uid, needs } = world;
  const secrets = importState.secrets;
  if (!secrets?.key) return;
  const { workspaceId, ownerId } = ws;
  await orm
    .update(importRun)
    .set({ status: 'canceled', finishedAt: new Date(), leaseUntil: null })
    .where(
      and(
        eq(importRun.workspaceId, workspaceId),
        sql`${importRun.status} in ('queued', 'running', 'paused')`,
      ),
    );
  await orm
    .update(importConnection)
    .set({ endedAt: new Date(), keyCiphertext: null })
    .where(
      and(eq(importConnection.workspaceId, workspaceId), sql`${importConnection.endedAt} is null`),
    );
  const connectionId = crypto.randomUUID();
  await orm.insert(importConnection).values({
    id: connectionId,
    workspaceId,
    source: 'linear',
    orgId: importState.fake?.world.organization.id ?? 'org-1',
    orgName: 'Orchard',
    orgUrlKeys: ['orchard'],
    keyOwnerName: 'Ada Example',
    keyCiphertext: sealSecret(
      secrets.key,
      'import-key',
      importKeyContext(workspaceId, connectionId),
      importState.key,
    ),
    createdBy: ownerId,
    expiresAt: new Date(Date.now() + 24 * 3_600_000),
  });
  if (needs.has('importRunId')) {
    const [run] = await orm
      .insert(importRun)
      .values({
        workspaceId,
        connectionId,
        kind: 'dry_run',
        status: 'done',
        phase: 'plan',
        options: IMPORT_CASE_OPTIONS,
        optionsHash: optionsHash(IMPORT_CASE_OPTIONS),
        startedBy: ownerId,
        finishedAt: new Date(),
      })
      .returning({ id: importRun.id });
    if (!run) throw new Error('import run insert returned no row');
    ids.importRunId = run.id;
  }
  if (needs.has('importHeldTeamId')) {
    const [row] = await orm
      .insert(team)
      .values({
        workspaceId,
        key: `M${uid.slice(0, 8).toUpperCase()}`,
        name: `Moving ${uid}`,
        movingFrom: 'linear',
      })
      .returning({ id: team.id });
    if (!row) throw new Error('team insert returned no row');
    ids.importHeldTeamId = row.id;
  }
}
