import { useSyncExternalStore } from 'react';
import { type ProjectsState, projectsStore } from './projects-store.ts';

/** The projects the person sees; opening a screen with this reads them and keeps them fresh while it is open. */
export function useProjects(workspaceId: string): ProjectsState {
  return useSyncExternalStore(
    (listener) => projectsStore.subscribe(workspaceId, listener),
    () => projectsStore.getSnapshot(workspaceId),
  );
}
