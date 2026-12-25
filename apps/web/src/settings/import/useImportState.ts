import type { ImportRunDetail, ImportRunView, ImportState } from '@torch/shared/import-access';
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchImportRun, fetchImportState } from './api.ts';

export type Loaded<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; error: unknown };

/** Queued, working or waiting for something: the run is not over, so the page keeps asking. */
export const isActive = (run: Pick<ImportRunView, 'status'> | null | undefined): boolean =>
  run?.status === 'queued' || run?.status === 'running' || run?.status === 'paused';

/** How often a page that shows a run in progress asks the server where it is. */
export const POLL_MS = 2000;

/**
 * The state of the import, read when the page opens and again every two seconds while a run is going and the page is in view.
 * A failed background read keeps what the page already shows: only a first read that fails is an error. A tab that comes back
 * into view reads at once.
 */
export function useImportState(workspaceId: string) {
  const [state, setState] = useState<Loaded<ImportState>>({ status: 'loading' });
  const latest = useRef(0);
  const mounted = useRef(true);

  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const data = await fetchImportState(workspaceId);
      if (mounted.current && mine === latest.current) setState({ status: 'ready', data });
    } catch (error) {
      if (mounted.current && mine === latest.current)
        setState((current) => (current.status === 'ready' ? current : { status: 'error', error }));
    }
  }, [workspaceId]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);

  const going = state.status === 'ready' && state.data.enabled && isActive(state.data.run);
  useEffect(() => {
    if (!going) return;
    const visible = () => document.visibilityState === 'visible';
    const timer = setInterval(() => {
      if (visible()) void reload();
    }, POLL_MS);
    const onVisible = () => {
      if (visible()) void reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [going, reload]);

  return { state, reload };
}

/** The report of a run that has ended, read once for each run and each change of how it ended. Nothing is read while `wanted` is false. */
export function useRunDetail(workspaceId: string, run: ImportRunView | null, wanted: boolean) {
  const [detail, setDetail] = useState<Loaded<ImportRunDetail>>({ status: 'loading' });
  const id = run && wanted ? run.id : null;
  const how = run && wanted ? `${run.status}:${run.finishedAt ?? ''}` : '';
  // `how` is part of the key: the same run read again once it has ended.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by id and by how the run ended, on purpose
  useEffect(() => {
    if (id === null) return;
    let alive = true;
    setDetail({ status: 'loading' });
    fetchImportRun(workspaceId, id).then(
      (data) => alive && setDetail({ status: 'ready', data }),
      (error) => alive && setDetail({ status: 'error', error }),
    );
    return () => {
      alive = false;
    };
  }, [workspaceId, id, how]);
  return detail;
}
