// What the cycle screens read for one team: its cycles (a snapshot shape, so no live connection), the team's time zone and,
// for the active cycle only, its stats (one request). The pure helpers here are the rules the list shows by.
import { useLiveQuery } from '@tanstack/react-db';
import type { CycleStats } from '@torch/shared/planning/cycle-stats';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../api.ts';
import { compareCycles, cyclePhase } from '../issues/model/cycles.ts';
import { adminApi } from '../settings/admin-api.ts';
import type { SyncedCycle, SyncedTeam } from '../sync/collections.ts';
import { refresher, useSnapshot, useSnapshots } from '../sync/snapshot-hooks.ts';

/** How many completed cycles the list shows before it folds the older ones. */
export const COMPLETED_VISIBLE = 6;

export type CycleGroups = {
  active: SyncedCycle | undefined;
  upcoming: SyncedCycle[];
  /** Latest first. */
  completed: SyncedCycle[];
};

export function splitCycles(rows: readonly SyncedCycle[]): CycleGroups {
  const sorted = [...rows].sort(compareCycles);
  return {
    active: sorted.find((cycle) => cyclePhase(cycle) === 'active'),
    upcoming: sorted.filter((cycle) => cyclePhase(cycle) === 'upcoming'),
    completed: sorted.filter((cycle) => cyclePhase(cycle) === 'completed'),
  };
}

/** Whole percent of the scope that is done, in the unit the cycle is counted in; 0 before the first day or for no scope. */
export function percentDone(stats: CycleStats): number {
  const last = stats.days.at(-1);
  if (!last) return 0;
  const done = stats.unit === 'points' ? last.completed : last.completedCount;
  const scope = stats.unit === 'points' ? last.scope : last.scopeCount;
  return scope > 0 ? Math.min(100, Math.round((done / scope) * 100)) : 0;
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** A day of the team's calendar: the instant read in the team's zone, whatever zone the viewer is in. */
export function formatCycleDay(instant: string, zone: string, locale: string): string {
  const key = `${locale}|${zone}`;
  let format = dayFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: zone });
    dayFormats.set(key, format);
  }
  return format.format(new Date(instant));
}

export type CycleDetail = { cycle: unknown; stats: CycleStats };

/** `GET /cycles/:id`: the cycle and the numbers behind its charts. */
export const fetchCycleDetail = (workspaceId: string, cycleId: string) =>
  apiFetch<CycleDetail>(`/api/w/${workspaceId}/cycles/${cycleId}`);

/** `POST /cycles/:id/complete`: closes a running cycle now; its unfinished issues go to the next one. */
export const completeCycle = (workspaceId: string, cycleId: string) =>
  apiFetch<{ txid: number }>(`/api/w/${workspaceId}/cycles/${cycleId}/complete`, {
    method: 'POST',
  });

export type CyclesState = {
  ready: boolean;
  groups: CycleGroups;
  /** The team's IANA zone; null until it is read (the dates wait for it). */
  zone: string | null;
  /** The stats of the active cycle, null when there is none or they are not read yet. */
  stats: CycleStats | null;
  statsError: boolean;
};

export function useCycles(workspaceId: string, team: SyncedTeam): CyclesState {
  const collection = useSnapshot({ kind: 'cycles', workspaceId, teamId: team.id });
  const live = useLiveQuery({ query: (q) => q.from({ row: collection }) });
  const { data: rows } = live;
  const groups = useMemo(() => splitCycles(rows), [rows]);

  // The scheduler starts and closes cycles without this page knowing: opening a cycle screen reads the cycles again at
  // once, whatever the age of the last read.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one read per screen opening
  useEffect(() => {
    refresher.request({ kind: 'cycles', workspaceId, teamId: team.id }, { now: true });
  }, [workspaceId, team.id]);

  const [zone, setZone] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    adminApi.getTeamSettings(workspaceId, team.id).then(
      ({ settings }) => {
        if (current) setZone(settings.timezone);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [workspaceId, team.id]);

  const activeId = groups.active?.id;
  const [read, setRead] = useState<{ id: string; stats: CycleStats } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!activeId) return;
    let current = true;
    fetchCycleDetail(workspaceId, activeId).then(
      ({ stats }) => {
        if (current) setRead({ id: activeId, stats });
      },
      () => {
        if (current) setFailed(activeId);
      },
    );
    return () => {
      current = false;
    };
  }, [workspaceId, activeId]);

  return {
    ready: live.isReady,
    groups,
    zone,
    stats: activeId && read?.id === activeId ? read.stats : null,
    statsError: activeId !== undefined && failed === activeId,
  };
}

/** The numbers of one cycle (any phase), read once and again on `reload()` (after the cycle was completed, say). */
export function useCycleDetail(
  workspaceId: string,
  cycleId: string | undefined,
): { stats: CycleStats | null; error: boolean; reload: () => void } {
  const [version, setVersion] = useState(0);
  const [read, setRead] = useState<{ id: string; stats: CycleStats } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the signal to read again
  useEffect(() => {
    if (!cycleId) return;
    let current = true;
    fetchCycleDetail(workspaceId, cycleId).then(
      ({ stats }) => {
        if (!current) return;
        setRead({ id: cycleId, stats });
        setFailed(null);
      },
      () => {
        if (current) setFailed(cycleId);
      },
    );
    return () => {
      current = false;
    };
  }, [workspaceId, cycleId, version]);
  const reload = useCallback(() => setVersion((count) => count + 1), []);
  return {
    stats: cycleId && read?.id === cycleId ? read.stats : null,
    error: cycleId !== undefined && failed === cycleId,
    reload,
  };
}

/**
 * The end of the team's active cycle, for the settings preview: the planner chains the windows after it. Only a team that
 * has cycles on reads the snapshot; others have none.
 */
export function useActiveCycleEnd(workspaceId: string, team: SyncedTeam): Date | undefined {
  const [collection] = useSnapshots(
    team.cycles_enabled ? [{ kind: 'cycles' as const, workspaceId, teamId: team.id }] : [],
  );
  const live = useLiveQuery({
    query: (q) => (collection ? q.from({ row: collection }) : undefined),
  });
  const { data: rows } = live;
  const active = useMemo(() => (rows ? splitCycles(rows).active : undefined), [rows]);
  return active ? new Date(active.ends_at) : undefined;
}
