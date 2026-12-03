// What losing a team means for My Issues: its device copy holds rows of every team, so a lost team's rows would stay in it.
import { resetMentionCandidates } from '../editor/useMentionCandidates.ts';
import { resetTemplates } from '../templates/useTemplates.ts';
import type { ShapeKey } from './registry.ts';

/**
 * A team is gone for this person. An open My Issues shape starts over (the restart removes the copy the old instance
 * kept, once it has stopped, and the server answers the new one without the team's rows); one that is not open has only
 * the copy on the device, which goes at once.
 */
export function forgetMyIssues(
  registry: { isOpen(key: ShapeKey): boolean; restart(key: ShapeKey): void },
  workspaceId: string,
  deleteCopy: (workspaceId: string) => Promise<unknown>,
): void {
  const key: ShapeKey = { kind: 'myIssues', workspaceId };
  if (registry.isOpen(key)) registry.restart(key);
  else void deleteCopy(workspaceId).catch(() => {});
}

/**
 * A team is gone for this person: the lists kept in memory for its screens (the people it offered to mention, its
 * templates) must not outlive the access. The next screen that wants one asks the server, which answers 404.
 */
export function forgetTeamLists(workspaceId: string, teamId: string): void {
  resetMentionCandidates(workspaceId, teamId);
  resetTemplates(workspaceId, teamId);
}
