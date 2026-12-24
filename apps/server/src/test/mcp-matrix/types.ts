// The shape of the tool matrix. One row is one (tool, target) pair; the runner calls it as every person and compares the
// answers with `allowed`, which is written from the permission rules of the app, never from running the code.
import type { McpWorld, PersonKey } from '../mcp-fixtures.ts';

export type Denial = 'not_found' | 'forbidden';

export type MatrixRow = {
  tool: string;
  /** What the call is aimed at, for the failure message ("a private-team issue"). */
  target: string;
  args(world: McpWorld): Record<string, unknown>;
  /** Everybody else gets `denied` and no data. */
  allowed: readonly PersonKey[];
  /** The answer for the people not allowed; `not_found` unless the row says otherwise. */
  denied?: Denial;
  deniedFor?: Partial<Record<PersonKey, Denial>>;
  /** An extra look at what an allowed person got. */
  check?(person: PersonKey, data: unknown, world: McpWorld): void;
};

/**
 * A group of tools that arrive together (issues, planning, handoffs). `todo: true` is the named skip: the group has no
 * rows yet and the structural test says so out loud; the sub-phase that adds the tools removes it. The final check of
 * the tool groups fails while any group is still `todo`.
 */
export type MatrixGroup = {
  name: string;
  tools: readonly string[];
  todo?: true;
  rows: readonly MatrixRow[];
};
