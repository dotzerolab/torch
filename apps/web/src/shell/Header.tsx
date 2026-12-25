import { PanelLeft, Plus, Search } from 'lucide-react';
import type { SessionWorkspace } from '../auth/useSession.ts';
import { Button } from '../design/components/Button.tsx';
import { IconButton } from '../design/components/IconButton.tsx';
import { Tooltip } from '../design/components/Tooltip.tsx';
import { useT } from '../design/locale.tsx';
import { createDialog } from '../issues/create-store.ts';
import { paletteStore } from '../palette/palette-store.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { ThemeMenu } from './ThemeMenu.tsx';

/** The bar above the page: sidebar button when the sidebar is out of sight, where you are, the theme menu. */
export function Header({
  workspace,
  team,
  section,
  showSidebarButton,
  onOpenSidebar,
}: {
  workspace: SessionWorkspace;
  team: SyncedTeam | null;
  /** The name of a page that is not about a team (Settings): shown in place of the team. */
  section?: string;
  showSidebarButton: boolean;
  onOpenSidebar: () => void;
}) {
  const t = useT();
  return (
    <header className="shell-header">
      {showSidebarButton ? (
        <IconButton
          label={t('shell.openSidebar')}
          icon={<PanelLeft size={16} aria-hidden="true" />}
          onClick={onOpenSidebar}
        />
      ) : null}
      <div className="crumb">
        {section || team ? (
          <>
            <span className="crumb__workspace" data-testid="workspace-name">
              {workspace.name}
            </span>
            <span className="crumb__separator" aria-hidden="true">
              /
            </span>
            <h1 className="crumb__title">{section ?? team?.name}</h1>
          </>
        ) : (
          <h1 className="crumb__title" data-testid="workspace-name">
            {workspace.name}
          </h1>
        )}
      </div>
      <div className="shell-header__tools">
        <IconButton
          label={t('palette.open')}
          icon={<Search size={16} aria-hidden="true" />}
          data-testid="palette-open"
          onClick={() => paletteStore.open()}
        />
        {team && !section ? (
          team.moving_from ? (
            // A team that is being moved in takes no new issue until an admin finishes the move. The button stays in the
            // tab order, so the reason is read out with it; pressing it asks for the dialog all the same, and the host
            // answers with the reason, which is what a touch screen (no hover) shows.
            <>
              <Tooltip content={t('mutation.error.team_moving')} side="bottom">
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="create-issue"
                  aria-disabled="true"
                  aria-describedby="create-issue-moving"
                  onClick={() => createDialog.open()}
                >
                  <Plus size={14} aria-hidden="true" />
                  {t('issues.create.open')}
                </Button>
              </Tooltip>
              <span id="create-issue-moving" className="visually-hidden">
                {t('mutation.error.team_moving')}
              </span>
            </>
          ) : (
            <Button
              size="sm"
              variant="primary"
              data-testid="create-issue"
              onClick={() => createDialog.open()}
            >
              <Plus size={14} aria-hidden="true" />
              {t('issues.create.open')}
            </Button>
          )
        ) : null}
        <ThemeMenu />
      </div>
    </header>
  );
}
