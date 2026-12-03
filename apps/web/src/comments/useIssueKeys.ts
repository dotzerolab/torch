import { useContext, useMemo } from 'react';
import { ShellContext } from '../shell/ShellContext.ts';

/**
 * The upper-case keys of the teams the reader can see, for `MarkdownContent`: an identifier such as `ENG-12` is drawn as
 * a link only when its team is in this set. The teams of the shell are the ones the server shows this person.
 */
export function useIssueKeys(): ReadonlySet<string> {
  const teams = useContext(ShellContext)?.teams;
  return useMemo(() => new Set((teams ?? []).map((team) => team.key.toUpperCase())), [teams]);
}
