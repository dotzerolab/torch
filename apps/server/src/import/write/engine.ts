// The part of writing every kind shares: take the locks, read the rows again under them, decide each object again, and
// write what the decision says together with its reference and its report lines, in the transaction the caller owns.
//
// Locks, always in this order (the order of the cycle tick and of the services, so no cycle of waits can form):
//   team rows (by id)  ->  the rows of the objects of the batch (by id)  ->  rows this transaction inserts.
// A person who edits an object of the batch waits for the batch and then finds what the batch saved; the batch never
// decides on a row it did not lock. What the planning step said is a preview: it is never an input here.
import { embeddedFile, externalRef, importNote, team } from '@torch/shared/db/schema';
import type { ImportCounts, ImportKind, ImportNote } from '@torch/shared/import-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Tx } from '../../db.ts';
import { type HereEntry, type HereRows, loadHere, lockRows, SOURCE } from '../here.ts';
import { mapItem } from '../map/index.ts';
import type { MapContext, Mapped, SourceItem } from '../map/types.ts';
import { type Base, type Decision, decideObject, type Policy } from '../merge.ts';
import type { PhaseContext } from '../phase.ts';
import { labelOf, short } from '../plan.ts';

export type Done = Extract<Mapped, { fields: unknown }>;
export type Counts = ImportCounts[ImportKind];

export type Env = {
  pc: PhaseContext;
  map: MapContext;
  workspaceId: string;
  policy: Policy;
  /** The one clock of the phase: what a step writes as "now" (a tombstone, a line of history). */
  now: Date;
  /** Per kind, what was found and what was done: kept in the position of the run. */
  counts: ImportCounts;
  /** What to do after the transaction has committed (a stored file that no text holds any more is removed). */
  afterCommit: (() => Promise<void>)[];
  /** The report lines of this batch. */
  notes: ImportNote[];
  /** How much may be missing from the source before nothing is taken away from a team. */
  brake: { minimum: number; fraction: number };
  /** Per team of the source: what this run created and changed in it, for the one event each changed team gets. */
  perTeam: PerTeam;
};

export type PerTeam = Record<string, { created: number; updated: number }>;

export function bumpTeam(
  env: { perTeam: PerTeam },
  teamExternalId: string | null,
  what: 'created' | 'updated',
  by = 1,
): void {
  if (!teamExternalId || by === 0) return;
  const row = env.perTeam[teamExternalId] ?? { created: 0, updated: 0 };
  row[what] += by;
  env.perTeam[teamExternalId] = row;
}

export type Planned = {
  item: SourceItem;
  mapped: Done;
  /** The row as it is under the lock; null when there is none. */
  here: HereEntry | null;
  decision: Decision;
  /** What the object would have been, for the fields this step leaves out (see `leave`). */
  full: Done;
};

/** Fields and sets a step leaves to a later one: they are neither decided nor written here, and their base stays. */
export type Leave = { fields?: readonly string[]; sets?: readonly string[] };

export function emptyCounts(): ImportCounts {
  const zero = (): Counts => ({ found: 0, create: 0, update: 0, same: 0, conflict: 0, skipped: 0 });
  return Object.fromEntries(
    [
      'user',
      'team',
      'state',
      'label',
      'cycle',
      'project',
      'milestone',
      'project_update',
      'initiative',
      'document',
      'issue',
      'relation',
      'comment',
      'link',
      'view',
      'template',
    ].map((kind) => [kind, zero()]),
  ) as ImportCounts;
}

const without = <T extends Record<string, unknown>>(value: T, names: readonly string[]): T => {
  if (names.length === 0) return value;
  const copy: Record<string, unknown> = { ...value };
  for (const name of names) delete copy[name];
  return copy as T;
};

/** What an object leaves out of the decision of this step. */
export function narrow(mapped: Done, leave: Leave): Done {
  return {
    ...mapped,
    fields: without(mapped.fields, leave.fields ?? []),
    sets: without(mapped.sets, leave.sets ?? []),
  };
}

/** The rows of the teams, locked `for no key update` in order of id. */
export async function lockTeams(
  tx: Tx,
  workspaceId: string,
  teamIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(teamIds)].sort();
  for (let i = 0; i < ids.length; i += 1000) {
    await tx
      .select({ id: team.id })
      .from(team)
      .where(and(eq(team.workspaceId, workspaceId), inArray(team.id, ids.slice(i, i + 1000))))
      .orderBy(team.id)
      .for('no key update');
  }
}

export type Hooks = {
  /** The teams an object touches: their rows are locked before anything else. */
  teamIds(mapped: Done): string[];
  leave?: Leave;
  /** A row that must not be touched at all (a comment deleted here): the decision becomes `same`. */
  untouchable?(here: HereEntry): boolean;
  /**
   * The ids of the objects that refer to a row that is not here (an issue, a parent comment): they are left out and
   * counted as skipped, and the next run brings them once what they refer to has come.
   */
  missing?(tx: Tx, mapped: Done[]): Promise<Set<string>>;
};

/** The ids among `ids` of a table that have a row of this workspace. */
export async function rowsThatExist(
  tx: Tx,
  workspaceId: string,
  table: PgTable,
  ids: readonly string[],
): Promise<Set<string>> {
  const t = table as unknown as typeof team;
  const out = new Set<string>();
  for (const part of chunk([...new Set(ids)], 1000)) {
    if (part.length === 0) continue;
    const rows = await tx
      .select({ id: t.id })
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), inArray(t.id, part)));
    for (const r of rows) out.add(r.id);
  }
  return out;
}

/**
 * Maps the staged objects, locks, reads again and decides. `before` runs between the team locks and the row locks, for a
 * step that needs to take more locks first (a team an issue is leaving).
 */
export async function decideBatch(
  tx: Tx,
  env: Env,
  kind: ImportKind,
  items: readonly SourceItem[],
  hooks: Hooks,
  before?: (mapped: Done[]) => Promise<readonly string[]>,
): Promise<{ planned: Planned[]; rows: HereRows }> {
  const counts = env.counts[kind];
  const mappedList: { item: SourceItem; mapped: Done }[] = [];
  for (const item of items) {
    counts.found++;
    const mapped = mapItem(kind as never, item, env.map);
    if (!mapped) continue;
    if ('skip' in mapped) {
      counts.skipped++;
      continue;
    }
    mappedList.push({ item, mapped });
  }
  const extraTeams = before ? await before(mappedList.map((m) => m.mapped)) : [];
  await lockTeams(tx, env.workspaceId, [
    ...mappedList.flatMap((m) => hooks.teamIds(m.mapped)),
    ...extraTeams,
  ]);
  if (hooks.missing) {
    const skip = await hooks.missing(
      tx,
      mappedList.map((m) => m.mapped),
    );
    for (let i = mappedList.length - 1; i >= 0; i--) {
      const entry = mappedList[i] as (typeof mappedList)[number];
      if (!skip.has(entry.mapped.id)) continue;
      counts.skipped++;
      env.notes.push({
        code: 'reference_skipped',
        severity: 'info',
        kind,
        teamExternalId: entry.mapped.teamExternalId,
        identifier: labelOf(kind, entry.mapped.externalId, entry.mapped.fields, env.map),
        url: entry.mapped.url,
        data: { reason: 'not_here_yet', id: entry.mapped.id },
      });
      mappedList.splice(i, 1);
    }
  }
  const ids = mappedList.map((m) => m.mapped.id);
  await lockRows(tx, env.workspaceId, kind, ids);
  const rows = await loadHere(tx, env.workspaceId, kind, ids);

  const planned: Planned[] = [];
  for (const { item, mapped: full } of mappedList) {
    const mapped = narrow(full, hooks.leave ?? {});
    const here = rows.get(full.id) ?? null;
    let decision = decideObject(
      mapped,
      here,
      here?.base ?? rows.gone.get(full.id) ?? null,
      env.policy,
    );
    if (decision.op === 'gone') {
      counts.skipped++;
      env.notes.push({
        code: 'deleted_here',
        severity: 'info',
        kind,
        teamExternalId: full.teamExternalId,
        identifier: labelOf(kind, full.externalId, full.fields, env.map),
        url: full.url,
        data: { id: full.id },
      });
    } else if (here && hooks.untouchable?.(here)) {
      counts.skipped++;
      decision = {
        ...decision,
        op: 'same',
        set: {},
        sets: {},
        nextBase: here.base ?? {},
        conflicts: [],
      };
      env.notes.push({
        code: 'deleted_here',
        severity: 'info',
        kind,
        teamExternalId: full.teamExternalId,
        identifier: labelOf(kind, full.externalId, full.fields, env.map),
        url: full.url,
        data: { id: full.id },
      });
    } else if (decision.op === 'create') counts.create++;
    else if (decision.conflicts.length > 0) counts.conflict++;
    else if (decision.op === 'update') counts.update++;
    else counts.same++;
    // What both sides changed is listed again at every run. The planning step listed what it saw; a line that is
    // already in the report is not written twice (see `writeNotes`), a conflict that appeared since is.
    for (const c of decision.conflicts) {
      env.notes.push({
        code: 'conflict',
        severity: 'warning',
        kind,
        teamExternalId: full.teamExternalId,
        identifier: labelOf(kind, full.externalId, full.fields, env.map),
        url: full.url,
        data: { field: c.field, source: short(c.source), here: short(c.here), id: full.id },
      });
    }
    if (decision.op === 'create') bumpTeam(env, full.teamExternalId, 'created');
    else if (decision.op === 'update') bumpTeam(env, full.teamExternalId, 'updated');
    planned.push({ item, mapped, here, decision, full });
  }
  return { planned, rows };
}

export const chunk = <T>(list: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/** Inserts the rows in statements that stay far below the limit of parameters of one statement. */
export async function insertRows(
  tx: Tx,
  table: PgTable,
  rows: readonly Record<string, unknown>[],
  options: { doNothing?: boolean } = {},
): Promise<void> {
  if (rows.length === 0) return;
  const width = Math.max(1, Object.keys(rows[0] ?? {}).length);
  const size = Math.max(1, Math.floor(30_000 / width));
  for (const part of chunk(rows, size)) {
    const query = tx.insert(table).values(part as never);
    await (options.doNothing ? query.onConflictDoNothing() : query);
  }
}

/** The reference of each object that was created or whose base moved: one statement for the batch. */
export async function writeRefs(
  tx: Tx,
  env: Env,
  subjectType: string,
  list: readonly { id: string; externalId: string; url: string | null; base: Base }[],
): Promise<void> {
  for (const part of chunk(list, 1000)) {
    if (part.length === 0) continue;
    await tx
      .insert(externalRef)
      .values(
        part.map((p) => ({
          workspaceId: env.workspaceId,
          subjectType,
          subjectId: p.id,
          source: SOURCE,
          externalId: p.externalId,
          url: p.url,
          base: p.base,
        })),
      )
      .onConflictDoUpdate({
        target: [externalRef.workspaceId, externalRef.source, externalRef.externalId],
        set: { base: sql`excluded.base`, url: sql`excluded.url` },
      });
  }
}

/** The reference list of a batch: every object the decision touched (a create, an update, a rebase). */
export function refsOf(planned: readonly Planned[], base?: (p: Planned) => Base) {
  return planned
    .filter(
      (p) => p.decision.op === 'create' || p.decision.op === 'update' || p.decision.op === 'rebase',
    )
    .map((p) => ({
      id: p.full.id,
      externalId: p.full.externalId,
      url: p.full.url,
      base: base ? base(p) : p.decision.nextBase,
    }));
}

/** One row of `embedded_file` for each file a text holds that is not there yet; a text may name a file twice. */
export async function writeFileRows(
  tx: Tx,
  env: Env,
  planned: readonly Planned[],
): Promise<number> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const p of planned) {
    if (p.decision.op !== 'create' && p.decision.op !== 'update' && p.decision.op !== 'rebase')
      continue;
    for (const f of p.full.files) {
      rows.set(`${f.ownerType}|${f.ownerId}|${f.sourceKey}`, {
        id: f.id,
        workspaceId: env.workspaceId,
        ownerType: f.ownerType,
        ownerId: f.ownerId,
        sourceKey: f.sourceKey,
      });
    }
  }
  await insertRows(tx, embeddedFile, [...rows.values()], { doNothing: true });
  return rows.size;
}

/**
 * Report lines of the write step. The planning step of the same run has already listed what it saw; a line it listed
 * (same code, kind, name and field) is not written a second time, so the report counts each thing once.
 */
export async function writeNotes(tx: Tx, env: Env, notes: readonly ImportNote[]): Promise<void> {
  if (notes.length === 0) return;
  const codes = [...new Set(notes.map((n) => n.code))];
  const existing = await tx
    .select({
      code: importNote.code,
      kind: importNote.kind,
      identifier: importNote.identifier,
      data: importNote.data,
    })
    .from(importNote)
    .where(and(eq(importNote.runId, env.pc.run.id), inArray(importNote.code, codes)));
  type Line = {
    code: string;
    kind: string | null;
    identifier: string | null;
    data: Record<string, unknown>;
  };
  // A line is the same line when code, kind, name and field agree. A line the write step makes also carries our id of the
  // object: two objects with the same name (or none) are two lines. A line the planning step wrote has no id and stands
  // for every object of that name, so the write step does not say it again.
  const base = (n: Line) =>
    `${n.code}|${n.kind ?? ''}|${n.identifier ?? ''}|${String(n.data.field ?? '')}`;
  const withId = (n: Line) => `${base(n)}|${String(n.data.label ?? '')}|${String(n.data.id ?? '')}`;
  const planned = new Set(existing.filter((n) => n.data.id === undefined).map(base));
  const seen = new Set(existing.map(withId));
  const fresh: ImportNote[] = [];
  for (const n of notes) {
    const k = withId(n);
    const same = n.data.id === undefined ? seen.has(k) : seen.has(k) || planned.has(base(n));
    if (same) continue;
    seen.add(k);
    fresh.push(n);
  }
  if (fresh.length > 0) await env.pc.note(fresh, tx);
}

/** Retries a transaction the database chose as the victim of a deadlock or a failed serialisation: nothing was kept. */
export const RETRYABLE = new Set(['40P01', '40001']);

export const isRetryable = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return (
    (typeof code === 'string' && RETRYABLE.has(code)) ||
    (typeof cause === 'string' && RETRYABLE.has(cause))
  );
};
