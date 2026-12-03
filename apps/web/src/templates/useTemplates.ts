// The templates of a team, for the create dialog and the Templates page. They are read over REST and kept in memory for
// the page: read again when a screen mounts, when the window gets focus, when the connection comes back and after each
// write of ours; offline the last list of this visit stays. Nothing is stored on the device.
import type {
  TemplateDto,
  TemplateFields,
  TemplateInput,
  TemplateUpdateInput,
} from '@torch/shared/templates';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { ApiError } from '../api.ts';
import { adminApi } from '../settings/admin-api.ts';

type Entry = {
  templates: TemplateDto[];
  /** A list was read (or the team turned out to be gone): the screens may draw. */
  ready: boolean;
  /** The last read did not reach the server: what shows is the last list of this visit. */
  failed: boolean;
  /** The server does not know the team for this person (404). */
  teamGone: boolean;
};

const EMPTY: Entry = { templates: [], ready: false, failed: false, teamGone: false };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const keyOf = (workspaceId: string, teamId: string) => `${workspaceId}:${teamId}`;

let generation = 0;
const epochs = new Map<string, number>();
const stamp = (key: string) => `${generation}:${epochs.get(key) ?? 0}`;

const emit = () => {
  for (const listener of [...listeners]) listener();
};
const set = (key: string, next: Entry) => {
  entries.set(key, next);
  emit();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const reading = new Map<string, Promise<void>>();

/** Forgets what was read, for one team (it was lost) or for everything (tests). An answer asked for before is dropped. */
export function resetTemplates(workspaceId?: string, teamId?: string): void {
  if (workspaceId !== undefined && teamId !== undefined) {
    const key = keyOf(workspaceId, teamId);
    epochs.set(key, (epochs.get(key) ?? 0) + 1);
    entries.delete(key);
    reading.delete(key);
  } else {
    generation += 1;
    entries.clear();
    reading.clear();
  }
  emit();
}

async function read(workspaceId: string, teamId: string): Promise<void> {
  const key = keyOf(workspaceId, teamId);
  const running = reading.get(key);
  if (running) return running;
  const asked = stamp(key);
  const job = (async () => {
    let next: Entry;
    try {
      const { templates } = await adminApi.templates(workspaceId, teamId);
      next = { templates, ready: true, failed: false, teamGone: false };
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) {
        next = { templates: [], ready: true, failed: false, teamGone: true };
      } else {
        // No answer (or an error of the server): keep the last list of this visit; there is none yet, so it is empty.
        next = { ...(entries.get(key) ?? EMPTY), ready: true, failed: true };
      }
    } finally {
      if (stamp(key) === asked) reading.delete(key);
    }
    if (stamp(key) === asked) set(key, next);
  })();
  reading.set(key, job);
  return job;
}

export type Templates = Entry & {
  create: (input: { name: string; fields: TemplateFields }) => Promise<TemplateDto>;
  update: (templateId: string, patch: TemplateUpdateInput) => Promise<TemplateDto>;
  remove: (templateId: string) => Promise<void>;
};

export function useTemplates(workspaceId: string, teamId: string): Templates {
  const key = keyOf(workspaceId, teamId);
  const entry = useSyncExternalStore(subscribe, () => entries.get(key) ?? EMPTY);

  useEffect(() => {
    void read(workspaceId, teamId);
    const again = () => void read(workspaceId, teamId);
    window.addEventListener('focus', again);
    window.addEventListener('online', again);
    return () => {
      window.removeEventListener('focus', again);
      window.removeEventListener('online', again);
    };
  }, [workspaceId, teamId]);

  const create = useCallback(
    async (input: Omit<TemplateInput, 'teamId'>) => {
      const { template } = await adminApi.createTemplate(workspaceId, { ...input, teamId });
      await read(workspaceId, teamId);
      return template;
    },
    [workspaceId, teamId],
  );
  const update = useCallback(
    async (templateId: string, patch: TemplateUpdateInput) => {
      const { template } = await adminApi.updateTemplate(workspaceId, templateId, patch);
      await read(workspaceId, teamId);
      return template;
    },
    [workspaceId, teamId],
  );
  const remove = useCallback(
    async (templateId: string) => {
      await adminApi.deleteTemplate(workspaceId, templateId);
      await read(workspaceId, teamId);
    },
    [workspaceId, teamId],
  );
  return { ...entry, create, update, remove };
}
