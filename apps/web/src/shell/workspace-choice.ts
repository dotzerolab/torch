// Which workspace this tab shows, kept in the tab's session storage: a reload stays where the person was, and two tabs can
// show two workspaces. It is an id and nothing else; it goes when the person signs out or closes the tab. Storage may be
// missing or full: every access is guarded and the app then starts in the first workspace, as it does in a new tab.
const KEY = 'workspace-choice';

export function loadWorkspaceChoice(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function saveWorkspaceChoice(workspaceId: string): void {
  try {
    sessionStorage.setItem(KEY, workspaceId);
  } catch {
    // The choice lives as long as the page.
  }
}

export function forgetWorkspaceChoice(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // There was nothing to keep it in.
  }
}
