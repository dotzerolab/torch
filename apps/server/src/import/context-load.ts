// Builds the lookups the mapping needs from the staged copy and the workspace as it is now: people, teams, states, labels,
// cycles, projects, one identifier per issue. Shared by the planning step and the writer, so both see the same picture
// from the same input; the writer builds it again when it starts, and again when it resumes, from what is stored then.
// It keeps no list of the objects: only the small kinds and one line per issue, whatever the size of the run.
import { importConnection, importItem } from '@torch/shared/db/schema';
import type { StagedKind } from '@torch/shared/import-access';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { loadHereMembers, loadHereTeams, loadPeopleRefs } from './here.ts';
import { ContextBuilder } from './map/context.ts';
import type { HereMember } from './map/people.ts';
import type { MapContext } from './map/types.ts';
import type { PhaseContext } from './phase.ts';

export type LoadedContext = {
  map: MapContext;
  hereMembers: HereMember[];
  /** The comments of the source the current block of comments refers to as parents (filled by the caller per block). */
  known: Set<string>;
};

export async function loadMapContext(pc: PhaseContext, blockSize: number): Promise<LoadedContext> {
  const { orm } = pc;
  const runId = pc.run.id;
  const workspaceId = pc.run.workspaceId;
  const [connection] = await orm
    .select({ keys: importConnection.orgUrlKeys })
    .from(importConnection)
    .where(eq(importConnection.id, pc.run.connectionId));
  const hereMembers = await loadHereMembers(orm, workspaceId);
  const known = new Set<string>();
  const builder = new ContextBuilder({
    workspaceId,
    now: pc.now(),
    options: pc.options,
    orgUrlKeys: connection?.keys ?? [],
    fileHosts: pc.http.fileHosts,
    hereMembers,
    refs: await loadPeopleRefs(orm, workspaceId),
    hereTeams: await loadHereTeams(orm, workspaceId),
    commentExists: (id) => known.has(id),
  });

  const readBlocks = async (
    kind: StagedKind,
    narrow: 'whole' | 'issue' | 'relation' | 'otherComment',
  ): Promise<void> => {
    let after = 0;
    for (;;) {
      const base = and(
        eq(importItem.runId, runId),
        eq(importItem.kind, kind),
        gt(importItem.seq, after),
      );
      if (narrow === 'issue') {
        const rows = await orm
          .select({
            seq: importItem.seq,
            externalId: importItem.externalId,
            team: importItem.teamExternalId,
            identifier: sql<string | null>`${importItem.payload} ->> 'identifier'`,
            previous: sql<string[] | null>`${importItem.payload} -> 'previousIdentifiers'`,
          })
          .from(importItem)
          .where(base)
          .orderBy(asc(importItem.seq))
          .limit(blockSize);
        if (rows.length === 0) return;
        for (const r of rows) {
          builder.addIssue({
            externalId: r.externalId,
            teamExternalId: r.team,
            parentExternalId: null,
            payload: {
              identifier: r.identifier,
              previousIdentifiers: r.previous ?? [],
              team: { id: r.team },
            },
          });
        }
        after = rows[rows.length - 1]?.seq ?? after;
        continue;
      }
      if (narrow === 'relation') {
        const rows = await orm
          .select({
            seq: importItem.seq,
            externalId: importItem.externalId,
            type: sql<string | null>`${importItem.payload} ->> 'type'`,
            a: sql<string | null>`${importItem.payload} -> 'issue' ->> 'id'`,
            b: sql<string | null>`${importItem.payload} -> 'relatedIssue' ->> 'id'`,
          })
          .from(importItem)
          .where(base)
          .orderBy(asc(importItem.seq))
          .limit(blockSize);
        if (rows.length === 0) return;
        for (const r of rows) {
          builder.add('relation', {
            externalId: r.externalId,
            teamExternalId: null,
            parentExternalId: null,
            payload: { type: r.type, issue: { id: r.a }, relatedIssue: { id: r.b } },
          });
        }
        after = rows[rows.length - 1]?.seq ?? after;
        continue;
      }
      const where =
        narrow === 'otherComment'
          ? and(
              base,
              sql`coalesce(jsonb_typeof(${importItem.payload} -> 'issue'), 'null') <> 'object'`,
              sql`coalesce(jsonb_typeof(${importItem.payload} #> '{documentContent,issue}'), 'null') <> 'object'`,
            )
          : base;
      const rows = await orm
        .select({
          seq: importItem.seq,
          externalId: importItem.externalId,
          team: importItem.teamExternalId,
          parent: importItem.parentExternalId,
          payload: importItem.payload,
        })
        .from(importItem)
        .where(where)
        .orderBy(asc(importItem.seq))
        .limit(blockSize);
      if (rows.length === 0) return;
      for (const r of rows) {
        builder.add(kind, {
          externalId: r.externalId,
          teamExternalId: r.team,
          parentExternalId: r.parent,
          payload: r.payload,
        });
      }
      after = rows[rows.length - 1]?.seq ?? after;
    }
  };

  for (const kind of [
    'user',
    'team',
    'membership',
    'state',
    'label',
    'cycle',
    'project',
    'milestone',
    'project_update',
    'initiative',
    'initiative_update',
    'initiative_project',
    'document',
  ] as const) {
    await readBlocks(kind, 'whole');
  }
  await readBlocks('issue', 'issue');
  await readBlocks('relation', 'relation');
  await readBlocks('comment', 'otherComment');
  return { map: builder.finish(), hereMembers, known };
}
