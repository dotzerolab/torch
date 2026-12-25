// What the person chose on the teams step, and how it becomes the options of a run. Pure, so the rules are tested without a screen.
import type { ImportOptions, ImportSourceTeam } from '@torch/shared/import-access';

export type Choice = {
  /** Teams of the source to bring over, by their id there. */
  teamIds: string[];
  /** Teams that become private here, though they are public there (a private one stays private whatever is ticked). */
  privateTeamIds: string[];
  /** The team that receives the documents of the whole source workspace; null leaves them out. */
  workspaceDocumentsTeamId: string | null;
  /** Source user id to the address typed for that person. */
  emailOverrides: Record<string, string>;
};

export const EMPTY_CHOICE: Choice = {
  teamIds: [],
  privateTeamIds: [],
  workspaceDocumentsTeamId: null,
  emailOverrides: {},
};

/** A team that is not public in the source is private here, whatever is ticked. */
export const privateThere = (team: Pick<ImportSourceTeam, 'visibility'>): boolean =>
  team.visibility !== 'public';

/** The choice with one team ticked or unticked; what hangs on a team that is no longer chosen goes with it. */
export function withTeam(choice: Choice, teamId: string, chosen: boolean): Choice {
  const teamIds = chosen
    ? choice.teamIds.includes(teamId)
      ? choice.teamIds
      : [...choice.teamIds, teamId]
    : choice.teamIds.filter((id) => id !== teamId);
  return {
    ...choice,
    teamIds,
    privateTeamIds: choice.privateTeamIds.filter((id) => teamIds.includes(id)),
    workspaceDocumentsTeamId:
      choice.workspaceDocumentsTeamId !== null && teamIds.includes(choice.workspaceDocumentsTeamId)
        ? choice.workspaceDocumentsTeamId
        : null,
  };
}

export function withPrivate(choice: Choice, teamId: string, isPrivate: boolean): Choice {
  const rest = choice.privateTeamIds.filter((id) => id !== teamId);
  return { ...choice, privateTeamIds: isPrivate ? [...rest, teamId] : rest };
}

/** The options a run is started with: the choice, and the two switches that are made later (default: keep what is here, nothing confirmed). */
export function optionsOf(
  choice: Choice,
  extra: Partial<Pick<ImportOptions, 'conflicts' | 'confirmExposure'>> = {},
): ImportOptions {
  return {
    teamIds: choice.teamIds,
    privateTeamIds: choice.privateTeamIds,
    emailOverrides: choice.emailOverrides,
    workspaceDocumentsTeamId: choice.workspaceDocumentsTeamId,
    conflicts: extra.conflicts ?? 'keep_local',
    confirmExposure: extra.confirmExposure ?? false,
  };
}

/** The choice that an earlier run was started with (a reload, or a repeat). */
export function choiceOf(options: ImportOptions): Choice {
  return {
    teamIds: [...options.teamIds],
    privateTeamIds: [...options.privateTeamIds],
    workspaceDocumentsTeamId: options.workspaceDocumentsTeamId,
    emailOverrides: { ...options.emailOverrides },
  };
}
