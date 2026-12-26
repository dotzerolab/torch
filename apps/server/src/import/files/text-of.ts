// The text a `text:<hash>` file holds. A text too long for its place was cut where it is shown, and its whole is kept as a
// file made when the files are copied: the file step asks for it again by the name it was given, which is the hash of the
// text. The owner of the file names the object (by our id, made from the id in the source); the object is found among the
// staged ones, its text is composed again exactly as the mapping composed it, and only a text whose hash is the name is
// handed back. A name nothing matches is a file that is not found, never a text of something else.
import { importItem } from '@torch/shared/db/schema';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { loadMapContext } from '../context-load.ts';
import { importedId } from '../ids.ts';
import { fullTextOf, TEXT_KINDS, type TextKind } from '../map/objects.ts';
import { sha256Hex } from '../map/text.ts';
import type { MapContext } from '../map/types.ts';
import type { Phase, PhaseContext } from '../phase.ts';

type Row = { ownerType: string; ownerId: string; sourceKey: string };

const BLOCK = 500;
/** How long the lookups of one run are kept for the next text of the same run. */
const KEEP_MS = 5 * 60_000;

let kept: { runId: string; at: number; map: MapContext } | null = null;

async function mapOf(pc: PhaseContext): Promise<MapContext> {
  const now = Date.now();
  if (kept && kept.runId === pc.run.id && now - kept.at < KEEP_MS) return kept.map;
  const { map } = await loadMapContext(pc, BLOCK);
  kept = { runId: pc.run.id, at: now, map };
  return map;
}

/** Forgets the lookups of a run. */
export function forgetTextLookups(): void {
  kept = null;
}

/** Are lookups held? (for tests: nothing outside this file needs to know). */
export const textLookupsHeld = (): boolean => kept !== null;

/**
 * A step that frees the lookups of a whole workspace when it ends, however it ends: finished, stopped by a signal, or failed.
 * The next run builds them again from what is stored then.
 */
export function freeingTextLookups(step: Phase): Phase {
  return async (pc) => {
    try {
      await step(pc);
    } finally {
      forgetTextLookups();
    }
  };
}

const isTextKind = (kind: string): kind is TextKind =>
  (TEXT_KINDS as readonly string[]).includes(kind);

/** The staged object of `kind` whose id here is `ownerId`; the source's ids are only hashed here, so every one is tried. */
async function findOwner(pc: PhaseContext, kind: TextKind, ownerId: string) {
  const { orm } = pc;
  let after = 0;
  for (;;) {
    const rows = await orm
      .select({ seq: importItem.seq, externalId: importItem.externalId })
      .from(importItem)
      .where(
        and(eq(importItem.runId, pc.run.id), eq(importItem.kind, kind), gt(importItem.seq, after)),
      )
      .orderBy(asc(importItem.seq))
      .limit(5_000);
    for (const row of rows)
      if (importedId(pc.run.workspaceId, kind, row.externalId) === ownerId) return row.externalId;
    if (rows.length < 5_000) return null;
    after = rows[rows.length - 1]?.seq ?? after;
  }
}

export async function textOfStaged(row: Row, pc: PhaseContext): Promise<string | null> {
  const wanted = row.sourceKey;
  if (!wanted.startsWith('text:')) return null;
  const kinds: TextKind[] =
    row.ownerType === 'issue'
      ? ['issue', 'comment']
      : isTextKind(row.ownerType)
        ? [row.ownerType]
        : [];
  if (kinds.length === 0) return null;
  const { orm } = pc;
  const ownerExternalId = await findOwner(
    pc,
    'issue' === row.ownerType ? 'issue' : (row.ownerType as TextKind),
    row.ownerId,
  );
  if (ownerExternalId === null) return null;
  const map = await mapOf(pc);
  const fetchItems = async (where: ReturnType<typeof and>) => {
    const out: {
      externalId: string;
      teamExternalId: string | null;
      parentExternalId: string | null;
      payload: Record<string, unknown>;
    }[] = [];
    let after = 0;
    for (;;) {
      const rows = await orm
        .select({
          seq: importItem.seq,
          externalId: importItem.externalId,
          team: importItem.teamExternalId,
          parent: importItem.parentExternalId,
          payload: importItem.payload,
        })
        .from(importItem)
        .where(and(where, gt(importItem.seq, after)))
        .orderBy(asc(importItem.seq))
        .limit(BLOCK);
      for (const r of rows)
        out.push({
          externalId: r.externalId,
          teamExternalId: r.team,
          parentExternalId: r.parent,
          payload: r.payload as Record<string, unknown>,
        });
      if (rows.length < BLOCK) return out;
      after = rows[rows.length - 1]?.seq ?? after;
    }
  };
  const matches = (text: string | null) => text !== null && `text:${sha256Hex(text)}` === wanted;

  const ownerKind = row.ownerType as TextKind;
  const [owner] = await fetchItems(
    and(
      eq(importItem.runId, pc.run.id),
      eq(importItem.kind, ownerKind),
      eq(importItem.externalId, ownerExternalId),
    ),
  );
  if (owner) {
    const text = fullTextOf(ownerKind, owner, map);
    if (matches(text)) return text;
  }
  if (row.ownerType !== 'issue') return null;
  // A long comment on the issue holds its file in the issue's name.
  const comments = await fetchItems(
    and(
      eq(importItem.runId, pc.run.id),
      eq(importItem.kind, 'comment'),
      sql`(${importItem.payload} -> 'issue' ->> 'id' = ${ownerExternalId} or ${importItem.payload} #>> '{documentContent,issue,id}' = ${ownerExternalId})`,
    ),
  );
  for (const comment of comments) {
    const text = fullTextOf('comment', comment, map);
    if (matches(text)) return text;
  }
  return null;
}
