// The projects a person sees, in memory, one list per workspace. Projects span teams and a list of them does not fit a
// shape (Electric cannot join, and 500 ids do not fit a URL), so they are read over REST: when a screen opens, when the
// window gets focus, after the person's own write, and every 30 s while somebody is looking. Nothing is stored on the
// device. A read that fails keeps the last list and says so; a project the server no longer shows is gone from the list.
import { apiFetch } from '../api.ts';
import type { ProjectDto } from './types.ts';

/** The most projects one request carries (the server's limit). */
export const PAGE_SIZE = 200;
/** A burst of invalidations reads once now and once more after this long. */
export const BURST_MS = 3_000;
/** The period of the read while a screen is open. */
export const POLL_MS = 30_000;

export type ProjectsPage = { projects: ProjectDto[]; nextCursor: string | null };

export type ProjectsState = {
  /** The projects in the order the server gave them (newest first), archived ones included. */
  projects: readonly ProjectDto[];
  byId: ReadonlyMap<string, ProjectDto>;
  /** A read finished at least once since the store was empty. */
  ready: boolean;
  /** The last read did not reach the server: what shows is the last list of this visit. */
  failed: boolean;
};

const EMPTY: ProjectsState = { projects: [], byId: new Map(), ready: false, failed: false };

type Slot = {
  state: ProjectsState;
  listeners: Set<() => void>;
  running: Promise<void> | null;
  followUp: Promise<void> | null;
  lastStart: number;
  trailing: ReturnType<typeof setTimeout> | null;
  poll: ReturnType<typeof setInterval> | null;
};

function build(projects: readonly ProjectDto[], ready: boolean, failed: boolean): ProjectsState {
  return { projects, byId: new Map(projects.map((p) => [p.id, p])), ready, failed };
}

export function createProjectsStore(deps: {
  fetchPage: (workspaceId: string, cursor: string | null) => Promise<ProjectsPage>;
}) {
  const slots = new Map<string, Slot>();
  // Bumped by `reset`: a read asked for before it must not bring a list back.
  let epoch = 0;
  let focusBound = false;

  const slotOf = (workspaceId: string): Slot => {
    let slot = slots.get(workspaceId);
    if (!slot) {
      slot = {
        state: EMPTY,
        listeners: new Set(),
        running: null,
        followUp: null,
        lastStart: Number.NEGATIVE_INFINITY,
        trailing: null,
        poll: null,
      };
      slots.set(workspaceId, slot);
    }
    return slot;
  };
  const emit = (slot: Slot) => {
    for (const listener of [...slot.listeners]) listener();
  };
  const set = (slot: Slot, state: ProjectsState) => {
    slot.state = state;
    emit(slot);
  };

  async function readAll(workspaceId: string, slot: Slot): Promise<void> {
    const asked = epoch;
    const found: ProjectDto[] = [];
    try {
      let cursor: string | null = null;
      do {
        const page: ProjectsPage = await deps.fetchPage(workspaceId, cursor);
        found.push(...page.projects);
        cursor = page.nextCursor;
      } while (cursor !== null);
    } catch {
      // No answer, or a refusal: the last list stays, marked as old.
      if (epoch === asked) set(slot, build(slot.state.projects, true, true));
      return;
    }
    if (epoch === asked) set(slot, build(found, true, false));
  }

  function start(workspaceId: string, slot: Slot): Promise<void> {
    slot.lastStart = Date.now();
    const running = readAll(workspaceId, slot).finally(() => {
      if (slot.running === running) slot.running = null;
    });
    slot.running = running;
    return running;
  }

  /** Reads now. A call that comes while a read is on its way shares one more read, so at most one is ever in flight. */
  function refresh(workspaceId: string): Promise<void> {
    const slot = slotOf(workspaceId);
    if (!slot.running) return start(workspaceId, slot);
    slot.followUp ??= slot.running.then(() => {
      slot.followUp = null;
      return start(workspaceId, slot);
    });
    return slot.followUp;
  }

  /** Something may have changed: read now unless a read began less than 3 s ago, then read once when the 3 s are over. */
  function invalidate(workspaceId: string): void {
    const slot = slotOf(workspaceId);
    const since = Date.now() - slot.lastStart;
    if (!slot.running && since >= BURST_MS) {
      void refresh(workspaceId);
      return;
    }
    if (slot.trailing) return;
    slot.trailing = setTimeout(
      () => {
        slot.trailing = null;
        void refresh(workspaceId);
      },
      Math.max(0, BURST_MS - since),
    );
  }

  const onFocus = () => {
    for (const [workspaceId, slot] of slots) if (slot.listeners.size > 0) invalidate(workspaceId);
  };
  const syncFocus = () => {
    const wanted = [...slots.values()].some((slot) => slot.listeners.size > 0);
    if (wanted && !focusBound) window.addEventListener('focus', onFocus);
    if (!wanted && focusBound) window.removeEventListener('focus', onFocus);
    focusBound = wanted;
  };

  function subscribe(workspaceId: string, listener: () => void): () => void {
    const slot = slotOf(workspaceId);
    const first = slot.listeners.size === 0;
    slot.listeners.add(listener);
    if (first) {
      slot.poll = setInterval(() => void refresh(workspaceId), POLL_MS);
      syncFocus();
      invalidate(workspaceId);
    }
    return () => {
      slot.listeners.delete(listener);
      if (slot.listeners.size === 0) {
        if (slot.poll) clearInterval(slot.poll);
        slot.poll = null;
        syncFocus();
      }
    };
  }

  return {
    subscribe,
    refresh,
    invalidate,
    getSnapshot: (workspaceId: string): ProjectsState => slots.get(workspaceId)?.state ?? EMPTY,
    list: (workspaceId: string): readonly ProjectDto[] =>
      slots.get(workspaceId)?.state.projects ?? [],
    byId: (workspaceId: string, projectId: string): ProjectDto | undefined =>
      slots.get(workspaceId)?.state.byId.get(projectId),
    /** The server says a project is not there (404): it leaves the list without waiting for the next read. */
    drop(workspaceId: string, projectId: string): void {
      const slot = slots.get(workspaceId);
      if (!slot?.state.byId.has(projectId)) return;
      set(
        slot,
        build(
          slot.state.projects.filter((p) => p.id !== projectId),
          slot.state.ready,
          slot.state.failed,
        ),
      );
    },
    /** A project read on its own (with its content) replaces its row in the list, or joins it. */
    put(workspaceId: string, project: ProjectDto): void {
      const slot = slotOf(workspaceId);
      const { content: _content, ...row } = project;
      const known = slot.state.byId.has(project.id);
      set(
        slot,
        build(
          known
            ? slot.state.projects.map((p) => (p.id === project.id ? row : p))
            : [row, ...slot.state.projects],
          slot.state.ready,
          slot.state.failed,
        ),
      );
    },
    /** Forgets everything (sign-out). A read that is on its way is dropped when it lands. */
    reset(): void {
      epoch += 1;
      for (const slot of slots.values()) {
        if (slot.trailing) clearTimeout(slot.trailing);
        slot.trailing = null;
        slot.running = null;
        slot.followUp = null;
        slot.lastStart = Number.NEGATIVE_INFINITY;
        slot.state = EMPTY;
        emit(slot);
      }
    },
  };
}

export type ProjectsStore = ReturnType<typeof createProjectsStore>;

/** The store of the app: every read is `GET /projects`, archived projects included, paged to the end. */
export const projectsStore: ProjectsStore = createProjectsStore({
  fetchPage: (workspaceId, cursor) => {
    const query = new URLSearchParams({ includeArchived: 'true', limit: String(PAGE_SIZE) });
    if (cursor !== null) query.set('cursor', cursor);
    return apiFetch<ProjectsPage>(`/api/w/${workspaceId}/projects?${query}`);
  },
});
