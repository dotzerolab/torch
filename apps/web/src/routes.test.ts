import { describe, expect, it } from 'vitest';
import { parseRoute, routeTeamKey, splitIdentifier } from './routes.ts';

const GUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('parseRoute', () => {
  it('knows the planning screens', () => {
    expect(parseRoute('/teams/ENG/cycles')).toEqual({ name: 'cycles', key: 'ENG' });
    expect(parseRoute('/teams/ENG/cycles/3')).toEqual({ name: 'cycle', key: 'ENG', number: 3 });
    expect(parseRoute('/teams/ENG/triage')).toEqual({ name: 'triage', key: 'ENG' });
    expect(parseRoute('/projects')).toEqual({ name: 'projects' });
    expect(parseRoute(`/projects/${GUID}`)).toEqual({ name: 'project', id: GUID });
    expect(parseRoute('/roadmap')).toEqual({ name: 'roadmap' });
    expect(parseRoute('/initiatives')).toEqual({ name: 'initiatives' });
    expect(parseRoute(`/initiatives/${GUID}`)).toEqual({ name: 'initiative', id: GUID });
  });

  it('takes a trailing slash and an upper-case id on the planning screens', () => {
    expect(parseRoute('/teams/ENG/cycles/')).toEqual({ name: 'cycles', key: 'ENG' });
    expect(parseRoute('/roadmap/')).toEqual({ name: 'roadmap' });
    expect(parseRoute(`/projects/${GUID.toUpperCase()}`)).toEqual({ name: 'project', id: GUID });
    expect(parseRoute('/teams/E%2DNG/cycles/12')).toEqual({
      name: 'cycle',
      key: 'E-NG',
      number: 12,
    });
  });

  it('sends a malformed planning address home', () => {
    for (const path of [
      '/teams/ENG/cycles/0',
      '/teams/ENG/cycles/-1',
      '/teams/ENG/cycles/x',
      '/teams/ENG/cycles/1.5',
      '/teams/ENG/cycles/99999999999999999999',
      '/teams/ENG/cycles/3/extra',
      '/teams/ENG/triage/1',
      '/teams/%E0%A4%A/cycles',
      '/projects/not-a-guid',
      `/projects/${GUID}/extra`,
      '/roadmap/x',
      '/initiatives/not-a-guid',
      `/initiatives/${GUID}/extra`,
    ]) {
      expect(parseRoute(path), path).toEqual({ name: 'home' });
    }
  });

  it('knows each screen', () => {
    expect(parseRoute('/')).toEqual({ name: 'home' });
    expect(parseRoute('/teams/ENG')).toEqual({ name: 'team', key: 'ENG' });
    expect(parseRoute(`/teams/ENG/views/${GUID}`)).toEqual({
      name: 'teamView',
      key: 'ENG',
      viewId: GUID,
    });
    expect(parseRoute('/issues/ENG-12')).toEqual({ name: 'issue', identifier: 'ENG-12' });
    expect(parseRoute('/my-issues')).toEqual({ name: 'myIssues' });
    expect(parseRoute('/settings')).toEqual({ name: 'settings' });
    expect(parseRoute('/settings/profile')).toEqual({ name: 'settings' });
  });

  it('takes a trailing slash', () => {
    expect(parseRoute('/teams/ENG/')).toEqual({ name: 'team', key: 'ENG' });
    expect(parseRoute('/my-issues/')).toEqual({ name: 'myIssues' });
    expect(parseRoute('/issues/ENG-12/')).toEqual({ name: 'issue', identifier: 'ENG-12' });
  });

  it('reads the key from an encoded path', () => {
    expect(parseRoute('/teams/E%2DNG')).toEqual({ name: 'team', key: 'E-NG' });
  });

  it('sends what it does not know home', () => {
    for (const path of [
      '/nope',
      '/teams',
      '/teams/ENG/extra',
      '/teams/ENG/views',
      '/teams/ENG/views/not-a-guid',
      '/issues',
      '/issues/ENG',
      '/issues/ENG-x',
      '/issues/ENG-12/more',
      '/my-issues/x',
    ]) {
      expect(parseRoute(path)).toEqual({ name: 'home' });
    }
  });

  it('keeps the case of a view id the way the server stores it', () => {
    expect(parseRoute(`/teams/ENG/views/${GUID.toUpperCase()}`)).toEqual({
      name: 'teamView',
      key: 'ENG',
      viewId: GUID,
    });
  });
});

describe('routeTeamKey', () => {
  it('names the team a screen is about', () => {
    expect(routeTeamKey(parseRoute('/teams/ENG'))).toBe('ENG');
    expect(routeTeamKey(parseRoute(`/teams/OPS/views/${GUID}`))).toBe('OPS');
    expect(routeTeamKey(parseRoute('/issues/ENG-12'))).toBe('ENG');
    // A key may hold a dash itself; the number is what follows the last one.
    expect(routeTeamKey(parseRoute('/issues/A-B-7'))).toBe('A-B');
  });

  it('names the team of its cycles and its triage queue', () => {
    expect(routeTeamKey(parseRoute('/teams/ENG/cycles'))).toBe('ENG');
    expect(routeTeamKey(parseRoute('/teams/OPS/cycles/4'))).toBe('OPS');
    expect(routeTeamKey(parseRoute('/teams/ENG/triage'))).toBe('ENG');
  });

  it('names no team for the workspace-wide planning screens', () => {
    for (const path of ['/projects', `/projects/${GUID}`, '/roadmap', '/initiatives']) {
      expect(routeTeamKey(parseRoute(path)), path).toBeNull();
    }
  });

  it('names no team for the rest', () => {
    expect(routeTeamKey(parseRoute('/'))).toBeNull();
    expect(routeTeamKey(parseRoute('/my-issues'))).toBeNull();
    expect(routeTeamKey(parseRoute('/settings/profile'))).toBeNull();
  });
});

describe('splitIdentifier', () => {
  it('splits a team key and a number, the key may hold dashes', () => {
    expect(splitIdentifier('ENG-12')).toEqual({ key: 'ENG', number: 12 });
    expect(splitIdentifier('MY-TEAM-3')).toEqual({ key: 'MY-TEAM', number: 3 });
  });

  it('refuses what is not an identifier', () => {
    for (const bad of ['ENG', 'ENG-', 'ENG-0', '-5', 'ENG-1x', 'ENG-99999999999999999999']) {
      expect(splitIdentifier(bad)).toBeNull();
    }
  });
});

describe('parseRoute for the Inbox', () => {
  it('knows the Inbox and one handoff of it', () => {
    expect(parseRoute('/inbox')).toEqual({ name: 'inbox' });
    expect(parseRoute('/inbox/')).toEqual({ name: 'inbox' });
    expect(parseRoute(`/inbox/handoffs/${GUID}`)).toEqual({ name: 'handoff', id: GUID });
    expect(parseRoute(`/inbox/handoffs/${GUID.toUpperCase()}`)).toEqual({
      name: 'handoff',
      id: GUID,
    });
  });

  it('knows Sent, the team load and the report', () => {
    expect(parseRoute('/inbox/sent')).toEqual({ name: 'sent' });
    expect(parseRoute('/inbox/sent/')).toEqual({ name: 'sent' });
    expect(parseRoute('/team-load')).toEqual({ name: 'teamLoad' });
    expect(parseRoute('/report')).toEqual({ name: 'report' });
    for (const path of ['/team-load/x', '/report/x']) {
      expect(parseRoute(path), path).toEqual({ name: 'home' });
    }
    expect(routeTeamKey(parseRoute('/team-load'))).toBeNull();
  });

  it('knows the composer', () => {
    expect(parseRoute('/inbox/new')).toEqual({ name: 'compose' });
    expect(parseRoute('/inbox/new/')).toEqual({ name: 'compose' });
    expect(routeTeamKey(parseRoute('/inbox/new'))).toBeNull();
  });

  it('falls to the Inbox for a bad handoff id or an address under it it does not know', () => {
    for (const path of [
      '/inbox/handoffs/not-a-guid',
      '/inbox/handoffs',
      `/inbox/handoffs/${GUID}/extra`,
      '/inbox/other',
      `/inbox/${GUID}`,
    ]) {
      expect(parseRoute(path), path).toEqual({ name: 'inbox' });
    }
  });

  it('names no team for either screen', () => {
    expect(routeTeamKey(parseRoute('/inbox'))).toBeNull();
    expect(routeTeamKey(parseRoute(`/inbox/handoffs/${GUID}`))).toBeNull();
  });
});
