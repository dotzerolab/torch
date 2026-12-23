// Every tool the server offers, by group. A group lives in its own file, so adding tools never edits this one.
import type { ToolDefinition } from '../define.ts';
import { handoffTools } from './handoffs.ts';
import { issueTools } from './issues.ts';
import { meTools } from './me.ts';
import { planningTools } from './planning.ts';

export const CATALOGUE: readonly ToolDefinition[] = [
  ...meTools,
  ...issueTools,
  ...planningTools,
  ...handoffTools,
];
