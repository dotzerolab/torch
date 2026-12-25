// A text that a later run changed may no longer hold a file. Its row of `embedded_file` goes in the same transaction as
// the text, and the stored object goes after the commit; a failure to remove the object leaves it behind (nothing reads
// it any more) and never undoes the text. A file is kept while any other text of the same owner still holds it: the
// description of an issue and the comments of that issue share the files of the issue.
import { embeddedFile } from '@torch/shared/db/schema';
import type { ImportKind } from '@torch/shared/import-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import type { Env, Planned } from './engine.ts';

const EMBED = /embed:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** The ids of the files a text holds, as `embed:<id>` references. */
export function embedIds(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  return [...new Set([...text.matchAll(EMBED)].map((m) => (m[1] as string).toLowerCase()))];
}

/** Whether any text of the owner still names the file. Read after the new text is written. */
async function stillHeld(
  tx: Tx,
  workspaceId: string,
  row: { ownerType: string; ownerId: string },
  id: string,
): Promise<boolean> {
  const marker = `embed:${id}`;
  const where = (column: string, table: string, idColumn = 'id') =>
    sql`select 1 from ${sql.identifier(table)} where workspace_id = ${workspaceId} and ${sql.identifier(idColumn)} = ${row.ownerId} and strpos(${sql.identifier(column)}, ${marker}) > 0 limit 1`;
  const queries =
    row.ownerType === 'issue'
      ? [where('description', 'issue'), where('body', 'comment', 'issue_id')]
      : row.ownerType === 'document'
        ? [where('body', 'document')]
        : row.ownerType === 'project'
          ? [where('content', 'project')]
          : row.ownerType === 'project_update'
            ? [where('body', 'project_update')]
            : [where('description', 'initiative')];
  for (const query of queries) {
    const found = await tx.execute(query);
    if (found.rows.length > 0) return true;
  }
  return false;
}

/**
 * Removes the rows of the files that no text holds any more and returns what to do after the commit about their stored
 * objects. The ids come from a text that was just replaced.
 */
export async function releaseFiles(
  tx: Tx,
  env: Env,
  ids: readonly string[],
): Promise<(() => Promise<void>)[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({
      id: embeddedFile.id,
      ownerType: embeddedFile.ownerType,
      ownerId: embeddedFile.ownerId,
      storageKey: embeddedFile.storageKey,
    })
    .from(embeddedFile)
    .where(and(eq(embeddedFile.workspaceId, env.workspaceId), inArray(embeddedFile.id, [...ids])));
  const after: (() => Promise<void>)[] = [];
  for (const row of rows) {
    if (await stillHeld(tx, env.workspaceId, row, row.id)) continue;
    await tx
      .delete(embeddedFile)
      .where(and(eq(embeddedFile.workspaceId, env.workspaceId), eq(embeddedFile.id, row.id)));
    const key = row.storageKey;
    if (key && env.pc.storage) {
      const storage = env.pc.storage;
      after.push(async () => {
        try {
          await storage.remove(key);
        } catch {
          // Left behind: nothing reads it, and the text it belonged to is already written.
        }
      });
    }
  }
  return after;
}

/** After a batch of one kind: the files the changed texts no longer hold. */
export async function dropUnusedFiles(
  tx: Tx,
  env: Env,
  _kind: ImportKind,
  field: string,
  planned: readonly Planned[],
): Promise<(() => Promise<void>)[]> {
  const candidates = new Set<string>();
  for (const p of planned) {
    if (p.decision.op !== 'update' || !(field in p.decision.set)) continue;
    const after = new Set(embedIds(p.decision.set[field]));
    for (const id of embedIds(p.here?.fields[field])) if (!after.has(id)) candidates.add(id);
  }
  return releaseFiles(tx, env, [...candidates]);
}
