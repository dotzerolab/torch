// The saved views of the team on screen, as links under it in the sidebar: the person's own first, then the shared ones.
import { Users } from 'lucide-react';
import type { MouseEvent } from 'react';
import { useT } from '../design/locale.tsx';
import { navigate } from '../navigation.ts';
import { useSavedViews } from './useSavedViews.ts';

const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

export function SavedViews({
  workspaceId,
  team,
  activeViewId,
  onNavigate,
}: {
  workspaceId: string;
  team: { id: string; key: string };
  activeViewId: string | null;
  onNavigate?: () => void;
}) {
  const t = useT();
  const { views } = useSavedViews(workspaceId, team.id);
  if (views.length === 0) return null;
  return (
    <ul className="sidebar__views" aria-label={t('views.sidebar')}>
      {views.map((view) => {
        const href = `/teams/${encodeURIComponent(team.key)}/views/${view.id}`;
        return (
          <li key={view.id}>
            <a
              className="sidebar__item sidebar__item--view"
              href={href}
              data-testid={`view-${view.id}`}
              aria-current={view.id === activeViewId ? 'page' : undefined}
              onClick={(event) => {
                if (!isPlainClick(event)) return;
                event.preventDefault();
                navigate(href);
                onNavigate?.();
              }}
            >
              <span className="sidebar__view-name">{view.name}</span>
              {view.shared ? <Users size={12} aria-label={t('views.shared')} role="img" /> : null}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
