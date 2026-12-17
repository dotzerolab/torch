// What the palette can do besides finding an issue: go somewhere, create, change the look, switch workspace, ask for help.
// The list is built from what the person may use (the teams the shell holds, the settings sections of their role), so a
// command for a screen they do not have is not there to be chosen. Filtering is ours, and by word, not by the library.
import type { SessionWorkspace } from '../auth/useSession.ts';
import type { ThemePreference } from '../design/theme.ts';
import { settingsSections } from '../settings/access.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import { fold } from './fold.ts';

export type CommandGroup = 'create' | 'navigate' | 'view' | 'workspace' | 'help';

/** Groups in the order the palette draws them. */
export const COMMAND_GROUPS: readonly CommandGroup[] = [
  'create',
  'navigate',
  'view',
  'workspace',
  'help',
];

export type PaletteCommand = {
  id: string;
  labelKey: string;
  /** Values for the `{placeholders}` of the label. */
  labelVars?: Record<string, string>;
  /** Extra words that find the command besides its label. */
  keywords: string[];
  /** The shortcut that does the same, shown next to the command. */
  shortcut?: string;
  group: CommandGroup;
  run(): void;
};

export type PaletteContext = {
  workspace: SessionWorkspace;
  workspaces: SessionWorkspace[];
  teams: SyncedTeam[];
  /** The team on screen; null on a screen that is about no team (Settings, My issues). */
  team: SyncedTeam | null;
  /** The issue on screen (`ENG-12`), when the page is one: "Hand off…" starts from it. */
  issueIdentifier?: string | null;
  createIssue(): void;
  navigate(path: string): void;
  setTheme(mode: ThemePreference): void;
  toggleSidebar(): void;
  openHelp(): void;
  selectWorkspace(id: string): void;
};

const THEMES: ThemePreference[] = ['system', 'light', 'dark'];

export function buildCommands(context: PaletteContext): PaletteCommand[] {
  const { workspace, workspaces, teams, team } = context;
  const commands: PaletteCommand[] = [];

  if (team) {
    commands.push({
      id: 'create-issue',
      labelKey: 'issues.create.open',
      keywords: ['new', 'add'],
      shortcut: 'c',
      group: 'create',
      run: context.createIssue,
    });
  }

  commands.push({
    id: 'handoff',
    labelKey: 'handoff.compose.open',
    keywords: ['send', 'pass', 'give', 'delegate', 'inbox'],
    group: 'create',
    run: () =>
      context.navigate(
        context.issueIdentifier
          ? `/inbox/new?issue=${encodeURIComponent(context.issueIdentifier)}`
          : '/inbox/new',
      ),
  });

  for (const target of teams) {
    commands.push({
      id: `team:${target.key}`,
      labelKey: 'palette.cmd.goToTeam',
      labelVars: { team: target.name },
      keywords: [target.key, target.name],
      group: 'navigate',
      run: () => context.navigate(`/teams/${encodeURIComponent(target.key)}`),
    });
  }
  commands.push({
    id: 'my-issues',
    labelKey: 'palette.cmd.myIssues',
    keywords: ['assigned', 'mine'],
    group: 'navigate',
    run: () => context.navigate('/my-issues'),
  });
  commands.push(
    {
      id: 'projects',
      labelKey: 'palette.cmd.projects',
      keywords: ['milestones', 'planning'],
      shortcut: 'g p',
      group: 'navigate',
      run: () => context.navigate('/projects'),
    },
    {
      id: 'roadmap',
      labelKey: 'palette.cmd.roadmap',
      keywords: ['schedule', 'planning'],
      shortcut: 'g r',
      group: 'navigate',
      run: () => context.navigate('/roadmap'),
    },
  );
  // An initiative is not for a guest; a project is (they see it through a team of theirs).
  if (workspace.role !== 'guest') {
    commands.push({
      id: 'initiatives',
      labelKey: 'palette.cmd.initiatives',
      keywords: ['programs', 'planning'],
      group: 'navigate',
      run: () => context.navigate('/initiatives'),
    });
  }
  for (const target of teams) {
    const base = `/teams/${encodeURIComponent(target.key)}`;
    if (target.cycles_enabled) {
      commands.push({
        id: `cycles:${target.key}`,
        labelKey: 'palette.cmd.cycles',
        labelVars: { team: target.name },
        keywords: [target.key, target.name, 'sprint', 'iteration'],
        group: 'navigate',
        run: () => context.navigate(`${base}/cycles`),
      });
    }
    // Only people who can take an issue out of the queue are offered it.
    if (target.triage_enabled && workspace.role !== 'guest') {
      commands.push({
        id: `triage:${target.key}`,
        labelKey: 'palette.cmd.triage',
        labelVars: { team: target.name },
        keywords: [target.key, target.name, 'inbox', 'queue'],
        group: 'navigate',
        run: () => context.navigate(`${base}/triage`),
      });
    }
  }
  for (const section of settingsSections(workspace)) {
    commands.push({
      id: `settings:${section}`,
      labelKey: `palette.cmd.settings.${section}`,
      keywords: ['preferences', section],
      group: 'navigate',
      run: () => context.navigate(`/settings/${section}`),
    });
  }

  for (const mode of THEMES) {
    commands.push({
      id: `theme:${mode}`,
      labelKey: `palette.cmd.theme.${mode}`,
      keywords: ['appearance', 'color', 'colour'],
      group: 'view',
      run: () => context.setTheme(mode),
    });
  }
  commands.push({
    id: 'toggle-sidebar',
    labelKey: 'shortcuts.toggleSidebar',
    keywords: ['menu', 'navigation'],
    shortcut: 'mod+/',
    group: 'view',
    run: context.toggleSidebar,
  });

  for (const other of workspaces) {
    if (other.id === workspace.id) continue;
    commands.push({
      id: `workspace:${other.id}`,
      labelKey: 'palette.cmd.switchWorkspace',
      labelVars: { workspace: other.name },
      keywords: [other.name, other.slug],
      group: 'workspace',
      run: () => context.selectWorkspace(other.id),
    });
  }

  commands.push({
    id: 'help',
    labelKey: 'shortcuts.help',
    keywords: ['keyboard', 'keys', 'shortcuts'],
    shortcut: '?',
    group: 'help',
    run: context.openHelp,
  });
  return commands;
}

const wordsOf = (text: string): string[] =>
  fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * The commands whose label or keywords hold every word of the query as the start of a word, without regard to case or
 * accents, in their own order. An empty query is every command.
 */
export function matchCommands(
  commands: PaletteCommand[],
  query: string,
  t: (key: string, vars?: Record<string, string>) => string,
): PaletteCommand[] {
  const wanted = wordsOf(query);
  if (wanted.length === 0) return commands;
  return commands.filter((command) => {
    const words = wordsOf(
      `${t(command.labelKey, command.labelVars)} ${command.keywords.join(' ')}`,
    );
    return wanted.every((word) => words.some((candidate) => candidate.startsWith(word)));
  });
}
