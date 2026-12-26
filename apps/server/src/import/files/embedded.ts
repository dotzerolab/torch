// Reading a file that belongs to a text: the one place that decides who may open an `embedded_file` row and where the
// answer points. Access is the access to the object that holds the file, judged now (the person as the database says
// this moment, the object as it is stored now), never what was true when the file arrived: whoever can see the issue,
// document, project, project update or initiative sees its files, and nobody else learns that one exists.
//
// Every refusal is the same 404: a file that is not there, one of another workspace, one of an object the person
// cannot see, one whose object does not exist yet (the text is written before its files, so a row can be ahead of its
// owner), and a file kept from a text. A file that has not arrived is opened at the source only for a person who sees
// its text, and only if its address passes the host check again here: what the row says is never trusted blindly.
import {
  document,
  embeddedFile,
  initiative,
  issue,
  project,
  projectTeam,
  projectUpdate,
  team,
} from '@torch/shared/db/schema';
import { ATTACHMENT_TYPES } from '@torch/shared/mutations/attachment';
import { canSeeInitiative, canSeeProject, canSeeTeam } from '@torch/shared/permissions';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Orm, Tx } from '../../db.ts';
import { DOWNLOAD_LIFETIME_SECONDS } from '../../files/attachments.ts';
import type { FileStorage } from '../../files/storage.ts';
import { type Failure, refuse } from '../../issues/update-issue.ts';
import { currentActor } from '../../permissions/current-actor.ts';
import type { ClientActor } from '../../permissions/load-actor.ts';
import { loadVisibleProject } from '../../projects/visible.ts';
import { isUuid } from '../../util/uuid.ts';
import type { ImportHttp } from '../phase.ts';

/** Where a read goes: a signed address in our storage, or the copy the source still holds. */
export type EmbeddedFileTarget = { kind: 'stored' | 'source'; url: string };

export type EmbeddedReadResult = { ok: true; value: EmbeddedFileTarget } | Failure;

type Actor = NonNullable<Awaited<ReturnType<typeof currentActor>>>;

const notFound = () => refuse('not_found', 404);

async function teamIsVisible(tx: Tx, actor: Actor, teamId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: team.id, private: team.private })
    .from(team)
    .where(and(eq(team.workspaceId, actor.workspaceId), eq(team.id, teamId)));
  return (
    !!row && canSeeTeam(actor, { id: row.id, workspaceId: actor.workspaceId, private: row.private })
  );
}

/** Does the person see the object the file belongs to, now? */
export async function seesOwner(
  tx: Tx,
  actor: Actor,
  file: { ownerType: string; ownerId: string },
): Promise<boolean> {
  const { ownerId } = file;
  switch (file.ownerType) {
    case 'issue': {
      const [row] = await tx
        .select({ teamId: issue.teamId })
        .from(issue)
        .where(and(eq(issue.workspaceId, actor.workspaceId), eq(issue.id, ownerId)));
      return !!row && (await teamIsVisible(tx, actor, row.teamId));
    }
    case 'document': {
      const [row] = await tx
        .select({ teamId: document.teamId })
        .from(document)
        .where(and(eq(document.workspaceId, actor.workspaceId), eq(document.id, ownerId)));
      return !!row && (await teamIsVisible(tx, actor, row.teamId));
    }
    case 'project':
      return (await loadVisibleProject(tx, actor, ownerId)) !== null;
    case 'project_update': {
      const [row] = await tx
        .select({ projectId: projectUpdate.projectId })
        .from(projectUpdate)
        .where(
          and(
            eq(projectUpdate.workspaceId, actor.workspaceId),
            eq(projectUpdate.id, ownerId),
            isNull(projectUpdate.deletedAt),
          ),
        );
      return !!row && (await loadVisibleProject(tx, actor, row.projectId)) !== null;
    }
    case 'initiative': {
      if (!canSeeInitiative(actor)) return false;
      const [row] = await tx
        .select({ id: initiative.id })
        .from(initiative)
        .where(and(eq(initiative.workspaceId, actor.workspaceId), eq(initiative.id, ownerId)));
      return !!row;
    }
    default:
      return false;
  }
}

/**
 * The objects among `ids` of one type that the person sees: the same answer as `seesOwner` for each, in a fixed number of
 * queries whatever the number of ids (the report asks this for every file line of a page).
 */
export async function visibleOwnerIds(
  tx: Tx,
  actor: Actor,
  ownerType: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter(isUuid))];
  const seen = new Set<string>();
  if (wanted.length === 0) return seen;
  const teamsSeen = async (teamIds: readonly string[]): Promise<Set<string>> => {
    const rows = await tx
      .select({ id: team.id, private: team.private })
      .from(team)
      .where(and(eq(team.workspaceId, actor.workspaceId), inArray(team.id, [...new Set(teamIds)])));
    return new Set(
      rows
        .filter((r) =>
          canSeeTeam(actor, { id: r.id, workspaceId: actor.workspaceId, private: r.private }),
        )
        .map((r) => r.id),
    );
  };
  const projectsSeen = async (projectIds: readonly string[]): Promise<Set<string>> => {
    const rows = await tx
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.workspaceId, actor.workspaceId), inArray(project.id, [...projectIds])));
    const links = rows.length
      ? await tx
          .select({
            projectId: projectTeam.projectId,
            id: team.id,
            workspaceId: team.workspaceId,
            private: team.private,
          })
          .from(projectTeam)
          .innerJoin(
            team,
            and(eq(team.workspaceId, projectTeam.workspaceId), eq(team.id, projectTeam.teamId)),
          )
          .where(
            and(
              eq(projectTeam.workspaceId, actor.workspaceId),
              inArray(
                projectTeam.projectId,
                rows.map((r) => r.id),
              ),
            ),
          )
      : [];
    const out = new Set<string>();
    for (const row of rows) {
      const teams = links
        .filter((l) => l.projectId === row.id)
        .map((l) => ({ id: l.id, workspaceId: l.workspaceId, private: l.private }));
      if (canSeeProject(actor, teams)) out.add(row.id);
    }
    return out;
  };
  switch (ownerType) {
    case 'issue':
    case 'document': {
      const table = ownerType === 'issue' ? issue : document;
      const rows = await tx
        .select({ id: table.id, teamId: table.teamId })
        .from(table)
        .where(and(eq(table.workspaceId, actor.workspaceId), inArray(table.id, wanted)));
      const ok = rows.length ? await teamsSeen(rows.map((r) => r.teamId)) : new Set<string>();
      for (const r of rows) if (r.teamId && ok.has(r.teamId)) seen.add(r.id);
      return seen;
    }
    case 'project':
      return projectsSeen(wanted);
    case 'project_update': {
      const rows = await tx
        .select({ id: projectUpdate.id, projectId: projectUpdate.projectId })
        .from(projectUpdate)
        .where(
          and(
            eq(projectUpdate.workspaceId, actor.workspaceId),
            inArray(projectUpdate.id, wanted),
            isNull(projectUpdate.deletedAt),
          ),
        );
      const ok = rows.length ? await projectsSeen(rows.map((r) => r.projectId)) : new Set<string>();
      for (const r of rows) if (ok.has(r.projectId)) seen.add(r.id);
      return seen;
    }
    case 'initiative': {
      if (!canSeeInitiative(actor)) return seen;
      const rows = await tx
        .select({ id: initiative.id })
        .from(initiative)
        .where(and(eq(initiative.workspaceId, actor.workspaceId), inArray(initiative.id, wanted)));
      for (const r of rows) seen.add(r.id);
      return seen;
    }
    default:
      return seen;
  }
}

/** The address of the source's copy, if it is one this run may name: https, no credentials, a host of the list. */
function sourceAddress(sourceKey: string, http: ImportHttp): string | null {
  let url: URL;
  try {
    url = new URL(sourceKey);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  return http.fileHosts.includes(url.host) ? url.href : null;
}

export async function readEmbeddedFile(
  orm: Orm,
  storage: FileStorage | undefined,
  http: ImportHttp,
  requested: ClientActor,
  fileId: string,
  opts: { inline: boolean },
): Promise<EmbeddedReadResult> {
  if (!isUuid(fileId)) return notFound();

  const found = await orm.transaction(async (tx) => {
    const actor = await currentActor(tx, requested);
    if (!actor) return null;
    const [row] = await tx
      .select()
      .from(embeddedFile)
      .where(and(eq(embeddedFile.workspaceId, actor.workspaceId), eq(embeddedFile.id, fileId)));
    if (!row || !(await seesOwner(tx, actor, row))) return null;
    return row;
  });
  if (!found) return notFound();

  if (found.status !== 'ready') {
    const address = sourceAddress(found.sourceKey, http);
    return address ? { ok: true, value: { kind: 'source', url: address } } : notFound();
  }
  if (!storage) return refuse('storage_unavailable', 503);
  if (!found.storageKey || !found.fileName) return notFound();

  // Only the raster types a browser may show inside a page, and only the type stored at import (decided from the bytes).
  const spec = Object.hasOwn(ATTACHMENT_TYPES, found.contentType)
    ? ATTACHMENT_TYPES[found.contentType]
    : undefined;
  try {
    const url = await storage.presignDownload({
      key: found.storageKey,
      fileName: found.fileName,
      contentType: found.contentType,
      inline: opts.inline && spec?.inline === true,
      expiresInSeconds: DOWNLOAD_LIFETIME_SECONDS,
    });
    return { ok: true, value: { kind: 'stored', url } };
  } catch {
    return refuse('storage_unavailable', 503);
  }
}
