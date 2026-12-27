// The end of an import: the staged copy goes, the summary says what was done in numbers (not what the plan expected),
// each team that changed gets one `import.completed` event, the audit log gets its row, and the key is cleared (the
// connection stays open, as the runner leaves it, so the owner can connect again to repeat). The one place of the import that inserts into `event`: nothing else the import writes is an event,
// so nothing else it does can reach a notification, a mail or the feed of an integrator.
//
// The last transaction holds the events, the audit row, the key, the summary and the place of the run
// together, so a run that is stopped at any moment finds either all of it or none, and an event is never written twice.
import { event, importConnection, importRun, team } from '@torch/shared/db/schema';
import type { ImportCounts } from '@torch/shared/import-access';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/log.ts';
import { importedId } from '../ids.ts';
import type { Phase, PhaseContext } from '../phase.ts';
import { emptyCounts, type PerTeam } from './engine.ts';
import type { WriteState } from './phase.ts';
import type { PublishState } from './publish.ts';

type ClosePosition = { stagingGone: boolean; done: boolean };

const SOURCE = 'linear';

function addCounts(a: ImportCounts, b: ImportCounts): ImportCounts {
  const out = emptyCounts();
  for (const kind of Object.keys(out) as (keyof ImportCounts)[]) {
    for (const key of ['found', 'create', 'update', 'same', 'conflict', 'skipped'] as const)
      out[kind][key] = (a[kind]?.[key] ?? 0) + (b[kind]?.[key] ?? 0);
  }
  return out;
}

function addTeams(a: PerTeam, b: PerTeam): PerTeam {
  const out: PerTeam = {};
  for (const source of [a, b])
    for (const [team, row] of Object.entries(source)) {
      const into = out[team] ?? { created: 0, updated: 0 };
      into.created += row.created;
      into.updated += row.updated;
      out[team] = into;
    }
  return out;
}

export type CloseOptions = {
  /** Test code only: called after the staged copy is gone and before the last transaction. */
  afterStaging?: () => Promise<void> | void;
};

export function createClosePhase(options: CloseOptions = {}): Phase {
  return async function closePhase(pc: PhaseContext): Promise<void> {
    const { orm } = pc;
    const run = pc.run;
    const saved = (run.position as { close?: ClosePosition }).close;
    const position: ClosePosition = saved ?? { stagingGone: false, done: false };
    if (position.done) return;
    const keep = (tx?: Parameters<PhaseContext['save']>[2]) =>
      pc.save({ ...run.position, close: position }, {}, tx);

    // The staged copy: removed in parts, so a run of a hundred thousand objects never holds one long statement.
    if (!position.stagingGone) {
      for (;;) {
        if (pc.signal.aborted) return;
        const gone = await orm.execute(sql`
          delete from import_item where ctid in (
            select ctid from import_item where run_id = ${run.id}::uuid limit 5000)`);
        if ((gone.rowCount ?? 0) === 0) break;
      }
      position.stagingGone = true;
      await keep();
    }
    await options.afterStaging?.();

    const positions = run.position as { write?: WriteState; publish?: PublishState };
    const counts = addCounts(
      positions.write?.counts ?? emptyCounts(),
      positions.publish?.counts ?? emptyCounts(),
    );
    const perTeam = addTeams(positions.write?.perTeam ?? {}, positions.publish?.perTeam ?? {});
    const held = positions.publish?.held ?? [];

    await orm.transaction(async (tx) => {
      const touched = Object.entries(perTeam)
        .filter(([, row]) => row.created + row.updated > 0)
        .map(([externalId, row]) => ({
          teamId: importedId(run.workspaceId, 'team', externalId),
          ...row,
        }))
        .sort((a, b) => (a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0));
      // An event belongs to a team that is here. What was written can be filed under one that is not: an initiative led by
      // a team nobody chose to import, or a team somebody deleted here. The rows stay so until the events are in.
      const here = new Set(
        touched.length === 0
          ? []
          : (
              await tx
                .select({ id: team.id })
                .from(team)
                .where(
                  and(
                    eq(team.workspaceId, run.workspaceId),
                    inArray(
                      team.id,
                      touched.map((t) => t.teamId),
                    ),
                  ),
                )
                .for('key share')
            ).map((t) => t.id),
      );
      const changed = touched.filter((t) => here.has(t.teamId));
      if (changed.length > 0)
        await tx.insert(event).values(
          changed.map(({ teamId, created, updated }) => ({
            workspaceId: run.workspaceId,
            teamId,
            type: 'import.completed',
            version: 1,
            // Write time, as every other event.
            occurredAt: sql`clock_timestamp()`,
            actorId: run.startedBy,
            client: 'import' as const,
            clientName: null,
            subjectType: 'team',
            subjectId: teamId,
            data: { source: SOURCE, runId: run.id, created, updated },
          })),
        );

      const previous = (run.summary ?? {}) as Record<string, unknown>;
      await tx
        .update(importRun)
        .set({
          summary: {
            ...previous,
            // What was planned stays for comparison; `counts` is what was done.
            planned: previous.counts ?? null,
            counts,
            changedTeams: changed.length,
            heldTeams: held.length,
          },
        })
        .where(and(eq(importRun.workspaceId, run.workspaceId), eq(importRun.id, run.id)));

      await recordAudit(tx, {
        workspaceId: run.workspaceId,
        actorMemberId: run.startedBy,
        action: 'import.completed',
        targetType: 'import_run',
        targetId: run.id,
        metadata: {
          teams: changed.length,
          held: held.length,
          created: touched.reduce((n, t) => n + t.created, 0),
          updated: touched.reduce((n, t) => n + t.updated, 0),
        },
      });

      // The key is not needed again. The connection stays open, as the runner leaves it: the owner connects again to repeat.
      await tx
        .update(importConnection)
        .set({ keyCiphertext: null })
        .where(
          and(
            eq(importConnection.workspaceId, run.workspaceId),
            eq(importConnection.id, run.connectionId),
          ),
        );
      position.done = true;
      await keep(tx);
    });
  };
}

export const closePhase: Phase = createClosePhase();
