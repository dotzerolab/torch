// The command palette: one dialog with a text field and a list. Typing searches the issues of the workspace on the server
// (`useSearch`); offline or when the search is refused, the issues of the team on screen are matched here instead.
// Results live in this component only: closing the palette unmounts it, and nothing is written to web storage.
import { MAX_QUERY_LENGTH, type SearchHitDto } from '@torch/shared/search';
import { Command } from 'cmdk';
import { useMemo, useState } from 'react';
import { Dialog } from '../design/components/Dialog.tsx';
import { useT } from '../design/locale.tsx';
import { navigate, useLocation } from '../navigation.ts';
import { parseRoute } from '../routes.ts';
import { useShell } from '../shell/ShellContext.ts';
import { LocalIssues } from './LocalIssues.tsx';
import { SearchResults } from './SearchResults.tsx';
import { useSearch } from './useSearch.ts';

/** Errors the palette has its own text for; any other answer of the server reads as the generic one. */
const KNOWN_ERRORS = new Set(['rate_limited', 'search_timeout']);

export function Palette({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { workspace, teams, team } = useShell();
  const { pathname } = useLocation();
  const route = parseRoute(pathname);
  const [includeArchived, setIncludeArchived] = useState(false);
  const { query, setQuery, hits, status, errorCode } = useSearch(workspace.id, { includeArchived });

  // The local fallback needs a team on screen: a team, a view of it or one of its issues; never Settings or My issues.
  const teamOnScreen =
    team !== null && (route.name === 'team' || route.name === 'teamView' || route.name === 'issue')
      ? team
      : null;
  // A hit of a team the person no longer sees is gone, even if the answer was read a moment ago.
  const visible = useMemo(
    () => hits.filter((hit) => teams.some((candidate) => candidate.id === hit.teamId)),
    [hits, teams],
  );

  const openIssue = (identifier: string) => {
    // Close first, so the focus that comes back does not fight the screen that opens.
    onClose();
    navigate(`/issues/${encodeURIComponent(identifier)}`);
  };
  const showServer = status === 'ready' || status === 'loading';
  const fallback = status === 'offline' || status === 'error';

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('palette.title')}
      hideTitle
      className="palette"
    >
      <Command shouldFilter={false} label={t('palette.title')} loop className="palette__command">
        <div className="palette__bar">
          <Command.Input
            value={query}
            onValueChange={setQuery}
            placeholder={t('palette.placeholder')}
            maxLength={MAX_QUERY_LENGTH}
            className="palette__input"
          />
          <label className="palette__archived">
            <input
              type="checkbox"
              role="switch"
              checked={includeArchived}
              aria-checked={includeArchived}
              onChange={(event) => setIncludeArchived(event.target.checked)}
            />
            <span>{t('palette.includeArchived')}</span>
          </label>
        </div>
        <Command.List className="palette__list" label={t('palette.group.issues')}>
          {showServer && visible.length > 0 ? (
            <Command.Group heading={t('palette.group.issues')}>
              <SearchResults
                hits={visible as readonly SearchHitDto[]}
                onSelect={(hit) => openIssue(hit.identifier)}
              />
            </Command.Group>
          ) : null}
          {status === 'idle' ? <p className="palette__note">{t('palette.hint')}</p> : null}
          {status === 'loading' && visible.length === 0 ? (
            <p className="palette__note" role="status">
              {t('palette.loading')}
            </p>
          ) : null}
          {status === 'ready' && visible.length === 0 ? (
            <p className="palette__note">{t('palette.empty')}</p>
          ) : null}
          {status === 'offline' ? (
            <p className="palette__note" role="status">
              {t('palette.offlineNote')}
            </p>
          ) : null}
          {status === 'error' ? (
            <p className="palette__note palette__note--error" role="alert">
              {t(
                errorCode !== null && KNOWN_ERRORS.has(errorCode)
                  ? `palette.error.${errorCode}`
                  : 'palette.error.unknown',
              )}
            </p>
          ) : null}
          {fallback && teamOnScreen ? (
            <LocalIssues
              workspaceId={workspace.id}
              team={teamOnScreen}
              query={query}
              onSelect={openIssue}
            />
          ) : null}
        </Command.List>
      </Command>
    </Dialog>
  );
}
