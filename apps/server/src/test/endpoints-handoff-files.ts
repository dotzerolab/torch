// The endpoint cases of the files of handoffs, spread into `ENDPOINTS` (`endpoints.ts`), and the rows of the world they
// are called in. A file is part of its handoff: the same parties, the same 404 for everybody else (the owner and the
// admin included). The hand-written HTTP rows are in `permissions/http-rows-handoff-files.ts`.
import { handoffAttachment } from '@torch/shared/db/schema';
import { foldPathKey } from '@torch/shared/mutations/handoff-file';
import type { Orm } from '../db.ts';
import type { FakeStorage } from '../files/fake-storage.ts';
import { handoffAttemptKeyOf, handoffFinalKeyOf, stagingKeyOf } from '../files/keys.ts';
import type { EndpointCase, Ids } from './endpoints.ts';
import { addMember } from './fixtures.ts';

type Party = NonNullable<EndpointCase['party']>;
type HandoffKey = 'handoffId' | 'incomingHandoffId' | 'strangerHandoffId';
type FileKey = 'handoffFileId' | 'incomingHandoffFileId' | 'strangerHandoffFileId';

const api = (ids: Ids) => `/api/w/${ids.workspaceId}`;

/** The three handoffs, each with its file, and how the caller stands to each. */
const HANDOFFS: readonly (readonly [string, HandoffKey, FileKey, Party])[] = [
  ['as sender', 'handoffId', 'handoffFileId', 'sender'],
  ['as recipient', 'incomingHandoffId', 'incomingHandoffFileId', 'recipient'],
  ['not a party', 'strangerHandoffId', 'strangerHandoffFileId', 'stranger'],
];

export const HANDOFF_FILE_ENDPOINTS: EndpointCase[] = [
  {
    name: 'handoff files: init',
    method: 'POST',
    path: (ids) => `${api(ids)}/handoff-files`,
    body: (ids: Ids) => ({ path: `docs/${ids.uid}.txt`, size: 10 }),
    minRole: 'guest',
  },
  {
    name: 'handoff files: complete (as the uploader)',
    method: 'POST',
    path: (ids) => `${api(ids)}/handoff-files/${ids.pendingStagedFileId}/complete`,
    minRole: 'guest',
    party: 'sender',
  },
  {
    name: 'handoff files: complete (not the uploader)',
    method: 'POST',
    path: (ids) => `${api(ids)}/handoff-files/${ids.otherStagedFileId}/complete`,
    minRole: 'guest',
    party: 'stranger',
  },
  {
    name: 'handoff files: remove staged (as the uploader)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/handoff-files/${ids.stagedFileId}`,
    minRole: 'guest',
    party: 'sender',
  },
  {
    name: 'handoff files: remove staged (not the uploader)',
    method: 'DELETE',
    path: (ids) => `${api(ids)}/handoff-files/${ids.otherStagedFileId}`,
    minRole: 'guest',
    party: 'stranger',
  },
  ...HANDOFFS.flatMap(([label, handoffKey, fileKey, party]) => [
    ...(['files', 'manifest'] as const).map(
      (route): EndpointCase => ({
        name: `handoff files: ${route} (${label})`,
        method: 'GET',
        path: (ids) => `${api(ids)}/handoffs/${ids[handoffKey]}/${route}`,
        minRole: 'guest',
        party,
      }),
    ),
    ...(['url', 'text'] as const).map(
      (route): EndpointCase => ({
        name: `handoff files: ${route} (${label})`,
        method: 'GET',
        path: (ids) => `${api(ids)}/handoff-files/${ids[fileKey]}/${route}`,
        minRole: 'guest',
        party,
      }),
    ),
  ]),
];

/** What a world needs to know to make the rows of one attempt. */
type World = {
  orm: Orm;
  files: FakeStorage;
  workspaceId: string;
  teamId: string;
  actorId: string;
  needs: ReadonlySet<keyof Ids>;
};

const HELLO = new TextEncoder().encode('hello');

/**
 * The rows of the file cases: a ready file inside each of the three fixture handoffs (a small text file, its object in
 * the storage), and the caller's own staged files (one ready, one pending with its object at the staging key) plus a
 * pending one of somebody else. The handoffs themselves were made by the caller of this function.
 */
export async function handoffFileRows(world: World, ids: Ids): Promise<void> {
  const { orm, files, workspaceId, needs } = world;
  const insert = async (values: Partial<typeof handoffAttachment.$inferInsert>) => {
    const id = values.id ?? crypto.randomUUID();
    await orm.insert(handoffAttachment).values({
      workspaceId,
      uploaderId: world.actorId,
      path: 'notes/hello.txt',
      pathKey: foldPathKey('notes/hello.txt'),
      sizeBytes: HELLO.length,
      storageKey: values.storageKey ?? handoffFinalKeyOf(workspaceId, id),
      status: 'ready',
      readyAt: new Date(),
      ...values,
      id,
    });
    return id;
  };
  const inHandoff = async (handoffId: string, uploaderId: string) => {
    const id = crypto.randomUUID();
    const key = handoffAttemptKeyOf(workspaceId, id, crypto.randomUUID());
    files.put(key, HELLO, 'application/octet-stream');
    return insert({ id, handoffId, uploaderId, storageKey: key });
  };
  const stranger = async () =>
    (await addMember(orm, workspaceId, 'member', { teamIds: [world.teamId] })).id;

  if (needs.has('handoffFileId')) ids.handoffFileId = await inHandoff(ids.handoffId, world.actorId);
  if (needs.has('incomingHandoffFileId')) {
    ids.incomingHandoffFileId = await inHandoff(ids.incomingHandoffId, world.actorId);
  }
  if (needs.has('strangerHandoffFileId')) {
    ids.strangerHandoffFileId = await inHandoff(ids.strangerHandoffId, await stranger());
  }
  if (needs.has('stagedFileId')) {
    const id = crypto.randomUUID();
    const key = handoffAttemptKeyOf(workspaceId, id, crypto.randomUUID());
    files.put(key, HELLO, 'application/octet-stream');
    ids.stagedFileId = await insert({ id, storageKey: key });
  }
  const pending = async (uploaderId: string) => {
    const id = crypto.randomUUID();
    files.put(stagingKeyOf(workspaceId, id), HELLO, 'application/octet-stream');
    return insert({ id, uploaderId, status: 'pending', readyAt: null });
  };
  if (needs.has('pendingStagedFileId')) ids.pendingStagedFileId = await pending(world.actorId);
  if (needs.has('otherStagedFileId')) ids.otherStagedFileId = await pending(await stranger());
}
