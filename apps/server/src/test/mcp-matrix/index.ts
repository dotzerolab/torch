// Every group of the tool matrix. A group lives in its own file, so changes to different groups never touch the same lines.
import { HANDOFFS } from './handoffs.ts';
import { ISSUES } from './issues.ts';
import { ME } from './me.ts';
import { PLANNING } from './planning.ts';
import type { MatrixGroup } from './types.ts';

export const MATRIX_GROUPS: readonly MatrixGroup[] = [ME, ISSUES, PLANNING, HANDOFFS];
export const MCP_MATRIX = MATRIX_GROUPS.flatMap((group) => group.rows);
export type { MatrixGroup, MatrixRow } from './types.ts';
