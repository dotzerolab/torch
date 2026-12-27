import { type Locale, t as translate } from '@torch/shared/i18n';
import { describe, expect, it, vi } from 'vitest';
import type { SessionWorkspace } from '../auth/useSession.ts';
import type { SyncedTeam } from '../sync/collections.ts';
import {
  buildCommands,
  matchCommands,
  type PaletteCommand,
  type PaletteContext,
} from './commands.ts';

const workspace = (id: string, role: SessionWorkspace['role'] = 'owner'): SessionWorkspace => ({
  id,
  name: `Workspace ${id}`,
  slug: id,
  memberId: 'me',
  role,
});
const team = (key: string): SyncedTeam => ({
  id: `t-${key}`,
  workspace_id: 'w1',
  key,
  name: `Team ${key}`,
  private: false,
  cycles_enabled: false,
  triage_enabled: false,
  estimate_scale: 'fibonacci',
  moving_from: null,
});

function context(over: Partial<PaletteContext> = {}): PaletteContext {
  const eng = team('ENG');
  return {
    workspace: workspace('w1'),
    workspaces: [workspace('w1'), workspace('w2')],
    teams: [eng, team('OPS')],
    team: eng,
    createIssue: vi.fn(),
    navigate: vi.fn(),
    setTheme: vi.fn(),
    toggleSidebar: vi.fn(),
    openHelp: vi.fn(),
    selectWorkspace: vi.fn(),
    ...over,
  };
}

const tIn = (locale: Locale) => (key: string, vars?: Record<string, string>) =>
  translate(locale, key, vars);
const ids = (commands: PaletteCommand[]) => commands.map((command) => command.id);
const labels = (commands: PaletteCommand[], locale: Locale = 'en') =>
  commands.map((command) => tIn(locale)(command.labelKey, command.labelVars));

describe('buildCommands', () => {
  it('lists only the teams the shell holds', () => {
    const commands = buildCommands(context({ teams: [team('ENG')] }));

    expect(ids(commands)).toContain('team:ENG');
    expect(ids(commands)).not.toContain('team:OPS');
  });

  it('gives a guest no workflow, labels or members command', () => {
    const guest = buildCommands(context({ workspace: workspace('w1', 'guest') }));
    const owner = buildCommands(context());

    expect(ids(guest)).toEqual(
      expect.arrayContaining(['settings:profile', 'settings:teams', 'settings:connect-app']),
    );
    for (const hidden of [
      'settings:workflow',
      'settings:labels',
      'settings:templates',
      'settings:members',
      'settings:import',
    ]) {
      expect(ids(guest)).not.toContain(hidden);
      expect(ids(owner)).toContain(hidden);
    }
  });

  it('offers a guest "Create issue" with its shortcut, and no command that changes an issue', () => {
    // A guest creates issues and edits only the ones they created; the palette has no command that edits an issue.
    const guest = buildCommands(context({ workspace: workspace('w1', 'guest') }));
    const create = guest.find((command) => command.id === 'create-issue');

    expect(create).toMatchObject({ group: 'create', shortcut: 'c' });
    expect(guest.map((command) => command.group)).not.toContain('edit');
  });

  it('gives a member labels but not workflow or members', () => {
    const commands = buildCommands(context({ workspace: workspace('w1', 'member') }));

    expect(ids(commands)).toContain('settings:labels');
    expect(ids(commands)).not.toContain('settings:workflow');
    expect(ids(commands)).not.toContain('settings:templates');
    expect(ids(commands)).not.toContain('settings:members');
    expect(ids(commands)).not.toContain('settings:import');
  });

  it('has no create-issue command without a team on screen', () => {
    expect(ids(buildCommands(context()))).toContain('create-issue');
    expect(ids(buildCommands(context({ team: null })))).not.toContain('create-issue');
  });

  it('offers "Hand off…" to every role, from the issue on screen when there is one', () => {
    for (const role of ['owner', 'member', 'guest'] as const) {
      const navigate = vi.fn();
      const commands = buildCommands(context({ workspace: workspace('w1', role), navigate }));
      const handoff = commands.find((command) => command.id === 'handoff');
      expect(handoff, role).toMatchObject({ group: 'create', labelKey: 'handoff.compose.open' });
      handoff?.run();
      expect(navigate).toHaveBeenLastCalledWith('/inbox/new');
    }
    const navigate = vi.fn();
    buildCommands(context({ navigate, issueIdentifier: 'ENG-12' }))
      .find((command) => command.id === 'handoff')
      ?.run();
    expect(navigate).toHaveBeenCalledWith('/inbox/new?issue=ENG-12');
    expect(labels(buildCommands(context()), 'it')).toContain('Passa un handoff…');
  });

  it('goes to the roadmap, the projects and the initiatives', () => {
    const commands = buildCommands(context());
    const navigate = vi.fn();
    const owner = buildCommands(context({ navigate }));

    expect(labels(commands)).toEqual(
      expect.arrayContaining(['Go to roadmap', 'Go to projects', 'Go to initiatives']),
    );
    expect(labels(commands, 'it')).toEqual(
      expect.arrayContaining(['Vai alla roadmap', 'Vai ai progetti', 'Vai alle iniziative']),
    );
    owner.find((command) => command.id === 'roadmap')?.run();
    owner.find((command) => command.id === 'projects')?.run();
    owner.find((command) => command.id === 'initiatives')?.run();
    expect(navigate.mock.calls).toEqual([['/roadmap'], ['/projects'], ['/initiatives']]);
    expect(matchCommands(commands, 'roadmap', tIn('en')).map((c) => c.id)).toContain('roadmap');
  });

  it('gives a guest the projects and the roadmap, and no initiatives', () => {
    const guest = buildCommands(context({ workspace: workspace('w1', 'guest') }));

    expect(ids(guest)).toEqual(expect.arrayContaining(['projects', 'roadmap']));
    expect(ids(guest)).not.toContain('initiatives');
  });

  it('goes to the cycles and the triage queue of a team only when the team uses them', () => {
    const cycling = { ...team('ENG'), cycles_enabled: true };
    const triaging = { ...team('OPS'), triage_enabled: true };
    const plain = team('SUP');
    const navigate = vi.fn();
    const commands = buildCommands(
      context({ teams: [cycling, triaging, plain], team: cycling, navigate }),
    );

    expect(ids(commands)).toEqual(expect.arrayContaining(['cycles:ENG', 'triage:OPS']));
    expect(ids(commands)).not.toContain('cycles:OPS');
    expect(ids(commands)).not.toContain('triage:ENG');
    expect(
      ids(commands).filter((id) => id.endsWith(':SUP') && /^(cycles|triage)/.test(id)),
    ).toEqual([]);
    expect(labels(commands)).toEqual(
      expect.arrayContaining(['Go to cycles of Team ENG', 'Go to triage of Team OPS']),
    );
    commands.find((command) => command.id === 'cycles:ENG')?.run();
    commands.find((command) => command.id === 'triage:OPS')?.run();
    expect(navigate.mock.calls).toEqual([['/teams/ENG/cycles'], ['/teams/OPS/triage']]);
  });

  it('gives a guest no triage command: only others take issues out of the queue', () => {
    const triaging = { ...team('ENG'), triage_enabled: true };
    const guest = buildCommands(
      context({ workspace: workspace('w1', 'guest'), teams: [triaging], team: triaging }),
    );

    expect(ids(guest)).not.toContain('triage:ENG');
  });

  it('lists the other workspaces to switch to, and not the one in use', () => {
    const commands = buildCommands(context());
    const switches = commands.filter((command) => command.group === 'workspace');

    expect(ids(switches)).toEqual(['workspace:w2']);
    expect(labels(switches)).toEqual(['Switch to Workspace w2']);
    expect(ids(buildCommands(context({ workspaces: [workspace('w1')] })))).not.toContain(
      'workspace:w2',
    );
  });

  it('runs what each command names', () => {
    const c = context();
    const byId = (id: string) => buildCommands(c).find((command) => command.id === id);

    byId('create-issue')?.run();
    byId('team:OPS')?.run();
    byId('my-issues')?.run();
    byId('settings:members')?.run();
    byId('theme:dark')?.run();
    byId('toggle-sidebar')?.run();
    byId('help')?.run();
    byId('workspace:w2')?.run();

    expect(c.createIssue).toHaveBeenCalledTimes(1);
    expect(c.navigate).toHaveBeenNthCalledWith(1, '/teams/OPS');
    expect(c.navigate).toHaveBeenNthCalledWith(2, '/my-issues');
    expect(c.navigate).toHaveBeenNthCalledWith(3, '/settings/members');
    expect(c.setTheme).toHaveBeenCalledWith('dark');
    expect(c.toggleSidebar).toHaveBeenCalledTimes(1);
    expect(c.openHelp).toHaveBeenCalledTimes(1);
    expect(c.selectWorkspace).toHaveBeenCalledWith('w2');
  });

  it('encodes a team key in its address', () => {
    const odd = { ...team('ENG'), key: 'A B' };
    const c = context({ teams: [odd], team: odd });

    buildCommands(c)
      .find((command) => command.id === 'team:A B')
      ?.run();

    expect(c.navigate).toHaveBeenCalledWith('/teams/A%20B');
  });

  it('shows the shortcut of a command that has one', () => {
    const commands = buildCommands(context());

    expect(commands.find((command) => command.id === 'help')?.shortcut).toBe('?');
    expect(commands.find((command) => command.id === 'toggle-sidebar')?.shortcut).toBe('mod+/');
    expect(commands.find((command) => command.id === 'create-issue')?.shortcut).toBe('c');
  });

  it('gives every command an English and an Italian label that is not just its key', () => {
    const commands = buildCommands(context());

    expect(commands.length).toBeGreaterThan(10);
    for (const command of commands) {
      for (const locale of ['en', 'it'] as const) {
        const text = tIn(locale)(command.labelKey, command.labelVars);
        expect(text, `${command.id} in ${locale}`).not.toBe(command.labelKey);
        expect(text, `${command.id} in ${locale}`).not.toMatch(/\{\w+\}/);
      }
    }
  });

  it('puts the commands in group order: create, navigate, view, workspace, help', () => {
    const groups = buildCommands(context()).map((command) => command.group);
    const order = ['create', 'navigate', 'view', 'workspace', 'help'];

    expect([...new Set(groups)]).toEqual(order);
    expect(groups).toEqual([...groups].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  });
});

describe('matchCommands', () => {
  const command = (id: string, labelKey: string, keywords: string[] = []): PaletteCommand => ({
    id,
    labelKey,
    keywords,
    group: 'navigate',
    run: () => {},
  });

  it('finds "impostazioni" in Italian and "settings" in English', () => {
    const all = buildCommands(context());

    const italian = matchCommands(all, 'impostazioni', tIn('it'));
    const english = matchCommands(all, 'settings', tIn('en'));

    expect(ids(italian)).toContain('settings:profile');
    expect(ids(english)).toContain('settings:profile');
    expect(ids(matchCommands(all, 'impostazioni', tIn('en')))).not.toContain('settings:profile');
  });

  it('does not tell "caffe" from "caffè", or upper case from lower', () => {
    const coffee = [command('c', 'x.label', ['caffè']), command('o', 'x.other', ['tea'])];
    const text = (key: string) => (key === 'x.label' ? 'Un Caffè' : 'Other');

    expect(ids(matchCommands(coffee, 'caffe', text))).toEqual(['c']);
    expect(ids(matchCommands(coffee, 'CAFFÈ', text))).toEqual(['c']);
  });

  it('matches the start of words, in any order, in the label and the keywords', () => {
    const all = buildCommands(context());

    expect(ids(matchCommands(all, 'my iss', tIn('en')))).toEqual(['my-issues']);
    expect(ids(matchCommands(all, 'issue create', tIn('en')))).toContain('create-issue');
    // The team name is a keyword of its command.
    expect(ids(matchCommands(all, 'team ops', tIn('en')))).toContain('team:OPS');
    expect(ids(matchCommands(all, 'dark', tIn('en')))).toEqual(['theme:dark']);
  });

  it('does not match the middle of a word', () => {
    const all = buildCommands(context());

    expect(ids(matchCommands(all, 'ssues', tIn('en')))).toEqual([]);
  });

  it('returns every command for an empty query, in order', () => {
    const all = buildCommands(context());

    expect(matchCommands(all, '   ', tIn('en'))).toEqual(all);
  });
});
