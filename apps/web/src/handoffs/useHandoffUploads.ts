// The files of the handoff being written: each is staged on the server as soon as it is added (at most 4 at a time), shows
// its progress, can be retried or removed, and Send waits until none is on its way. A file that failed does not hold the
// others back: it is counted so the composer can say it will not be sent.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { deleteStagedFile } from './api.ts';
import { type Candidate, planUploads, type Refusal, uploadHandoffFile } from './uploads.ts';

export const PARALLEL_UPLOADS = 4;

export type UploadItem = {
  id: string;
  path: string;
  size: number;
  status: 'queued' | 'uploading' | 'done' | 'failed';
  progress: number;
  /** The id of the staged file on the server, once it is complete. */
  serverId?: string;
  error?: { code: string; limit?: number; message?: string };
};

export type HandoffUploads = {
  items: UploadItem[];
  refused: Refusal[];
  add: (candidates: Candidate[]) => void;
  retry: (id: string) => void;
  remove: (id: string) => void;
  dismissRefused: () => void;
  /** Drops every staged file (the composer is closed without sending). */
  discardAll: () => void;
  /** Nothing is left behind after a send: the files belong to the handoff now. */
  forgetAll: () => void;
  busy: boolean;
  failedCount: number;
  readyIds: string[];
  totalBytes: number;
};

let counter = 0;
const nextId = () => `u${++counter}`;

export function useHandoffUploads(workspaceId: string): HandoffUploads {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [refused, setRefused] = useState<Refusal[]>([]);
  const itemsRef = useRef<UploadItem[]>([]);
  const candidates = useRef(new Map<string, Candidate>());
  const controllers = useRef(new Map<string, AbortController>());
  const queue = useRef<string[]>([]);
  const running = useRef(0);
  const limits = useRef<{ maxFileBytes?: number }>({});
  const mounted = useRef(true);

  const commit = useCallback((next: UploadItem[]) => {
    itemsRef.current = next;
    if (mounted.current) setItems(next);
  }, []);
  const patch = useCallback(
    (id: string, change: Partial<UploadItem>) => {
      commit(itemsRef.current.map((item) => (item.id === id ? { ...item, ...change } : item)));
    },
    [commit],
  );

  const pump = useCallback(() => {
    while (running.current < PARALLEL_UPLOADS) {
      const id = queue.current.shift();
      if (id === undefined) return;
      const candidate = candidates.current.get(id);
      if (!candidate) continue;
      running.current += 1;
      const controller = new AbortController();
      controllers.current.set(id, controller);
      patch(id, { status: 'uploading', progress: 0 });
      uploadHandoffFile(
        workspaceId,
        candidate,
        (progress) => patch(id, { progress }),
        controller.signal,
      )
        .then(
          (done) => {
            if (controller.signal.aborted) {
              // Removed while it was finishing: the staged row goes with it.
              void deleteStagedFile(workspaceId, done.id).catch(() => {});
              return;
            }
            patch(id, { status: 'done', progress: 1, serverId: done.id });
          },
          (error: unknown) => {
            if (controller.signal.aborted) return;
            const failure =
              error instanceof ApiError
                ? {
                    code: error.code,
                    message: error.message,
                    ...(typeof error.details?.maxBytes === 'number'
                      ? { limit: error.details.maxBytes }
                      : {}),
                  }
                : { code: 'unknown' };
            if (failure.code === 'file_too_large' && 'limit' in failure) {
              limits.current = { maxFileBytes: failure.limit };
            }
            patch(id, { status: 'failed', error: failure });
          },
        )
        .finally(() => {
          running.current -= 1;
          controllers.current.delete(id);
          pump();
        });
    }
  }, [workspaceId, patch]);

  const add = useCallback(
    (found: Candidate[]) => {
      if (found.length === 0) return;
      const plan = planUploads(
        found,
        itemsRef.current.map((item) => item.path),
        limits.current,
      );
      if (plan.refused.length > 0) {
        setRefused((previous) => [
          ...previous,
          ...plan.refused.filter(
            (one) => !previous.some((old) => old.path === one.path && old.reason === one.reason),
          ),
        ]);
      }
      if (plan.accepted.length === 0) return;
      const created = plan.accepted.map((candidate): UploadItem => {
        const id = nextId();
        candidates.current.set(id, candidate);
        queue.current.push(id);
        return {
          id,
          path: candidate.path,
          size: candidate.file.size,
          status: 'queued',
          progress: 0,
        };
      });
      commit([...itemsRef.current, ...created]);
      pump();
    },
    [commit, pump],
  );

  const retry = useCallback(
    (id: string) => {
      const item = itemsRef.current.find((one) => one.id === id);
      if (item?.status !== 'failed') return;
      const { error: _error, ...rest } = item;
      commit(
        itemsRef.current.map((one) =>
          one.id === id ? { ...rest, status: 'queued', progress: 0 } : one,
        ),
      );
      queue.current.push(id);
      pump();
    },
    [commit, pump],
  );

  const remove = useCallback(
    (id: string) => {
      const item = itemsRef.current.find((one) => one.id === id);
      if (!item) return;
      controllers.current.get(id)?.abort();
      queue.current = queue.current.filter((queued) => queued !== id);
      candidates.current.delete(id);
      commit(itemsRef.current.filter((one) => one.id !== id));
      if (item.serverId) void deleteStagedFile(workspaceId, item.serverId).catch(() => {});
    },
    [commit, workspaceId],
  );

  const discardAll = useCallback(() => {
    for (const item of itemsRef.current) {
      controllers.current.get(item.id)?.abort();
      if (item.serverId) void deleteStagedFile(workspaceId, item.serverId).catch(() => {});
    }
    queue.current = [];
    candidates.current.clear();
    commit([]);
  }, [commit, workspaceId]);

  const forgetAll = useCallback(() => {
    queue.current = [];
    candidates.current.clear();
    commit([]);
  }, [commit]);

  // Leaving the screen stops what is on its way (the staged rows the server keeps are cleaned up after a day).
  useEffect(() => {
    mounted.current = true;
    const live = controllers.current;
    return () => {
      mounted.current = false;
      for (const controller of live.values()) controller.abort();
    };
  }, []);

  return {
    items,
    refused,
    add,
    retry,
    remove,
    dismissRefused: useCallback(() => setRefused([]), []),
    discardAll,
    forgetAll,
    busy: items.some((item) => item.status === 'queued' || item.status === 'uploading'),
    failedCount: items.filter((item) => item.status === 'failed').length,
    readyIds: items.flatMap((item) => (item.serverId ? [item.serverId] : [])),
    totalBytes: items.reduce((sum, item) => sum + item.size, 0),
  };
}
