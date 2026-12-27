import { describe, expect, it } from 'vitest';
import {
  choiceOf,
  EMPTY_CHOICE,
  optionsOf,
  privateThere,
  withPrivate,
  withTeam,
} from './choice.ts';

describe('the choice of teams', () => {
  it('ticking a team adds it once', () => {
    const one = withTeam(EMPTY_CHOICE, 'a', true);
    expect(withTeam(one, 'a', true).teamIds).toEqual(['a']);
    expect(withTeam(one, 'b', true).teamIds).toEqual(['a', 'b']);
  });

  it('unticking a team takes with it its private mark and its place as the team for documents', () => {
    let choice = withTeam(withTeam(EMPTY_CHOICE, 'a', true), 'b', true);
    choice = withPrivate(choice, 'a', true);
    choice = { ...choice, workspaceDocumentsTeamId: 'a' };

    choice = withTeam(choice, 'a', false);

    expect(choice).toMatchObject({
      teamIds: ['b'],
      privateTeamIds: [],
      workspaceDocumentsTeamId: null,
    });
  });

  it('a team that is not public there is private here', () => {
    expect(privateThere({ visibility: 'public' })).toBe(false);
    expect(privateThere({ visibility: 'private' })).toBe(true);
    expect(privateThere({ visibility: 'restricted' })).toBe(true);
  });

  it('makes options that keep what is here and confirm nothing, until told otherwise', () => {
    const choice = withTeam(EMPTY_CHOICE, 'a', true);

    expect(optionsOf(choice)).toEqual({
      teamIds: ['a'],
      privateTeamIds: [],
      emailOverrides: {},
      workspaceDocumentsTeamId: null,
      conflicts: 'keep_local',
      confirmExposure: false,
    });
    expect(optionsOf(choice, { conflicts: 'take_source', confirmExposure: true })).toMatchObject({
      conflicts: 'take_source',
      confirmExposure: true,
    });
  });

  it('reads the choice back from the options of a run, as a copy', () => {
    const options = optionsOf(withTeam(EMPTY_CHOICE, 'a', true));

    const choice = choiceOf(options);
    choice.teamIds.push('x');

    expect(options.teamIds).toEqual(['a']);
  });
});
