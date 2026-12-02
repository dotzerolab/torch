// The offline answer of the palette: the titles and identifiers of the issues of the team on screen, read from the shape
// the page already holds (the same collection, so no new request). It is mounted only on a screen that has a team.
import { useLiveQuery } from '@tanstack/react-db';
import { Command } from 'cmdk';
import { useMemo } from 'react';
import { useT } from '../design/locale.tsx';
import type { SyncedIssue, SyncedTeam } from '../sync/collections.ts';
import { useShape } from '../sync/shapes.ts';
import { matchLocalIssues } from './local-match.ts';

export function LocalIssues({
  workspaceId,
  team,
  query,
  onSelect,
}: {
  workspaceId: string;
  team: Pick<SyncedTeam, 'id' | 'key'>;
  query: string;
  onSelect: (identifier: string) => void;
}) {
  const t = useT();
  const collection = useShape({ kind: 'issues', workspaceId, teamId: team.id });
  const { data } = useLiveQuery({ query: (q) => q.from({ issue: collection }) });
  const matches = useMemo(
    () => matchLocalIssues(data as SyncedIssue[], team.key, query),
    [data, team.key, query],
  );
  if (matches.length === 0) return null;
  return (
    <Command.Group heading={t('palette.group.thisScreen')}>
      {matches.map((issue) => (
        <Command.Item
          key={issue.id}
          value={issue.id}
          className="palette-hit"
          onSelect={() => onSelect(issue.identifier)}
        >
          <span className="palette-hit__line">
            <span className="palette-hit__id">{issue.identifier}</span>
            <span className="palette-hit__title">{issue.title}</span>
          </span>
        </Command.Item>
      ))}
    </Command.Group>
  );
}
