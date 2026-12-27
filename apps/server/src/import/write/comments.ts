// Relations, comments and links: what hangs on an issue. Written after every issue is here. A comment is never changed
// once somebody deleted it here: nothing of it comes back, whatever the policy.
import { comment, issue, issueLink, issueRelation } from '@torch/shared/db/schema';
import type { ImportKind } from '@torch/shared/import-access';
import { and, eq } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import type { SourceItem } from '../map/types.ts';
import { toColumns } from './columns.ts';
import {
  type Done,
  decideBatch,
  type Env,
  type Hooks,
  insertRows,
  refsOf,
  rowsThatExist,
  writeFileRows,
  writeNotes,
  writeRefs,
} from './engine.ts';
import { dropUnusedFiles } from './files.ts';

type F = Record<string, string | null>;
const f = (m: Done): F => m.fields as F;

const TABLES = { relation: issueRelation, comment, link: issueLink } as const;

/** One batch of relations, comments (roots, then replies) or links. */
export async function writeAttachedBatch(
  tx: Tx,
  env: Env,
  kind: 'relation' | 'comment' | 'link',
  items: readonly SourceItem[],
): Promise<void> {
  const w = env.workspaceId;
  const hooks: Hooks = {
    teamIds: (m) =>
      kind === 'relation'
        ? [f(m).teamId as string, f(m).relatedTeamId as string]
        : [f(m).teamId as string],
    untouchable: kind === 'comment' ? (here) => here.fields.deletedAt !== null : undefined,
    missing: async (t, mapped) => {
      const ids = mapped.flatMap((m) =>
        kind === 'relation' ? [f(m).issueId, f(m).relatedIssueId] : [f(m).issueId],
      );
      const have = await rowsThatExist(t, w, issue, ids as string[]);
      const parents =
        kind === 'comment' ? mapped.map((m) => f(m).parentId).filter((p): p is string => !!p) : [];
      const haveParents = await rowsThatExist(t, w, comment, parents);
      return new Set(
        mapped
          .filter((m) => {
            const own =
              kind === 'relation'
                ? have.has(f(m).issueId as string) && have.has(f(m).relatedIssueId as string)
                : have.has(f(m).issueId as string);
            const parent = f(m).parentId;
            return !own || (kind === 'comment' && !!parent && !haveParents.has(parent));
          })
          .map((m) => m.id),
      );
    },
  };
  const { planned } = await decideBatch(tx, env, kind as ImportKind, items, hooks);
  const table = TABLES[kind];
  await insertRows(
    tx,
    table,
    planned
      .filter((p) => p.decision.op === 'create')
      .map((p) => ({ id: p.full.id, workspaceId: w, ...toColumns(kind, p.decision.set) })),
  );
  for (const p of planned) {
    if (p.decision.op !== 'update') continue;
    const columns = toColumns(kind, p.decision.set);
    if (Object.keys(columns).length === 0) continue;
    const t = table as unknown as typeof comment;
    await tx
      .update(t)
      .set(columns as never)
      .where(and(eq(t.workspaceId, w), eq(t.id, p.full.id)));
  }
  await writeRefs(tx, env, kind, refsOf(planned));
  if (kind === 'comment') {
    await writeFileRows(tx, env, planned);
    env.afterCommit.push(...(await dropUnusedFiles(tx, env, 'comment', 'body', planned)));
  }
  await writeNotes(tx, env, env.notes.splice(0));
}
