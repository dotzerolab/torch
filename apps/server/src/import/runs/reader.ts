// What one reader may see of a run's report. A run reads a whole workspace of the other tool, private teams included, and
// the people who run it are owners and administrators, who do not see every private team here. So every line of the
// report, and every part of its summary, is judged against this reader before it leaves the server:
//  - a team that exists here is seen by the people who see it here (members of a private team, everybody for a public one);
//  - a team that does not exist here yet is seen when it is public in the other tool, or by the person who typed the key
//    (their key shows it to them there anyway);
//  - a line about a file is seen by the people who see the object that holds the file, and carries no address;
//  - a line about nothing in particular (a person, the workspace) is seen by every owner and administrator.
// What is not seen is counted and nothing else: no name, key, title, identifier, address or person.

import type { ImportRunRow } from '@torch/shared/db/schema';
import { importConnection, team } from '@torch/shared/db/schema';
import type { ImportReport, ImportReportTeam } from '@torch/shared/import-access';
import { type Actor, canSeeTeam } from '@torch/shared/permissions';
import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../../db.ts';
import { seesOwner } from '../files/embedded.ts';
import { importedId } from '../ids.ts';

export type Reader = {
  /** False for a team this reader may not see, and for one nothing is known about. `null` (no team) is seen. */
  seesTeam(externalId: string | null): boolean;
  /** The external ids of the teams this reader sees. */
  visibleTeams(): readonly string[];
  /** Does this reader see the object that holds a file? Remembers its answers. */
  seesFileOwner(ownerType: string, ownerId: string): Promise<boolean>;
};

type SummaryTeam = { externalId: string; private: boolean };

const asTeams = (summary: Record<string, unknown> | null): Record<string, unknown>[] =>
  Array.isArray(summary?.teams) ? (summary.teams as Record<string, unknown>[]) : [];

export async function readerOf(tx: Tx, actor: Actor, run: ImportRunRow): Promise<Reader> {
  const workspaceId = run.workspaceId;
  const options = run.options as { teamIds?: unknown };
  const summaryTeams: SummaryTeam[] = asTeams(run.summary)
    .filter((t) => typeof t.externalId === 'string')
    .map((t) => ({ externalId: t.externalId as string, private: t.private !== false }));
  const external = new Set<string>([
    ...(Array.isArray(options.teamIds)
      ? (options.teamIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : []),
    ...summaryTeams.map((t) => t.externalId),
  ]);
  const idOf = new Map([...external].map((e) => [e, importedId(workspaceId, 'team', e)]));
  const rows =
    external.size === 0
      ? []
      : await tx
          .select({ id: team.id, private: team.private })
          .from(team)
          .where(and(eq(team.workspaceId, workspaceId), inArray(team.id, [...idOf.values()])));
  const here = new Map(rows.map((r) => [r.id, r]));
  const [connection] = await tx
    .select({ createdBy: importConnection.createdBy })
    .from(importConnection)
    .where(
      and(eq(importConnection.workspaceId, workspaceId), eq(importConnection.id, run.connectionId)),
    );
  const connected = connection?.createdBy === actor.memberId;
  const publicThere = new Map(summaryTeams.map((t) => [t.externalId, !t.private]));

  const visible = new Map<string, boolean>();
  for (const [ext, id] of idOf) {
    const row = here.get(id);
    visible.set(
      ext,
      row
        ? canSeeTeam(actor, { id: row.id, workspaceId, private: row.private })
        : connected || publicThere.get(ext) === true,
    );
  }

  const owners = new Map<string, boolean>();
  return {
    seesTeam: (externalId) => externalId === null || visible.get(externalId) === true,
    visibleTeams: () => [...visible].filter(([, v]) => v).map(([k]) => k),
    async seesFileOwner(ownerType, ownerId) {
      const key = `${ownerType}/${ownerId}`;
      const known = owners.get(key);
      if (known !== undefined) return known;
      const answer = await seesOwner(tx, actor, { ownerType, ownerId });
      owners.set(key, answer);
      return answer;
    },
  };
}

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The summary of a plan as this reader may see it; null while the plan has not written one. */
export function reportFor(
  summary: Record<string, unknown> | null,
  reader: Reader,
): ImportReport | null {
  if (!summary || !Array.isArray(summary.teams)) return null;
  const teams: ImportReportTeam[] = [];
  let hiddenTeams = 0;
  for (const raw of summary.teams as unknown[]) {
    const t = obj(raw);
    const externalId = str(t.externalId);
    if (!reader.seesTeam(externalId) || externalId === '') {
      hiddenTeams++;
      continue;
    }
    teams.push({
      externalId,
      key: str(t.key),
      name: str(t.name),
      private: t.private === true,
      effectivePrivate: t.effectivePrivate === true,
      blocked: t.blocked === true,
      members: count(t.members),
      pending: count(t.pending),
    });
  }
  const people = (Array.isArray(summary.people) ? (summary.people as unknown[]) : []).map((raw) => {
    const p = obj(raw);
    return {
      externalId: str(p.externalId),
      name: str(p.name),
      how: str(p.how, 'new') as ImportReport['people'][number]['how'],
      active: p.active === true,
      mayJoinPrivate: p.mayJoinPrivate === true,
    };
  });
  const exposure = (Array.isArray(summary.exposure) ? (summary.exposure as unknown[]) : [])
    .map((raw) => obj(raw))
    .filter((e) => reader.seesTeam(str(e.teamExternalId)) && str(e.teamExternalId) !== '')
    .map((e) => ({
      teamExternalId: str(e.teamExternalId),
      sees: (Array.isArray(e.sees) ? e.sees : []).filter((x): x is string => typeof x === 'string'),
      extra: (Array.isArray(e.extra) ? e.extra : []).map((x) => {
        const extra = obj(x);
        return {
          memberId: str(extra.memberId),
          name: str(extra.name),
          why: (extra.why === 'cannot_see_it_there'
            ? 'cannot_see_it_there'
            : 'no_linear_account') as 'no_linear_account' | 'cannot_see_it_there',
        };
      }),
      pending: (Array.isArray(e.pending) ? e.pending : []).filter(
        (x): x is string => typeof x === 'string',
      ),
    }));
  return {
    counts: obj(summary.counts) as ImportReport['counts'],
    teams,
    hiddenTeams,
    people,
    peopleTotal: count(summary.peopleTotal),
    exposure,
    files: { count: count(obj(summary.files).count) },
    blockers: count(summary.blockers),
    noteCounts: [],
  };
}
