// The issues of the team on screen, matched by what was typed: the offline answer of the palette. Only titles and
// identifiers (the device copy of a list holds no description), and only the issues that are not archived.
import type { SyncedIssue } from '../sync/collections.ts';
import { containsWords } from './fold.ts';

export type LocalIssue = { id: string; identifier: string; title: string };

export const LOCAL_LIMIT = 20;

export function matchLocalIssues(
  issues: readonly SyncedIssue[],
  teamKey: string,
  query: string,
): LocalIssue[] {
  const found: LocalIssue[] = [];
  const newestFirst = [...issues].sort((a, b) => b.number - a.number);
  for (const issue of newestFirst) {
    if (issue.archived_at !== null) continue;
    const identifier = `${teamKey}-${issue.number}`;
    if (!containsWords(`${identifier} ${issue.title}`, query)) continue;
    found.push({ id: issue.id, identifier, title: issue.title });
    if (found.length === LOCAL_LIMIT) break;
  }
  return found;
}
