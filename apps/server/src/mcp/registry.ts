// Every tool the endpoint serves, by group. A group lives in its own file under `tools/`, so adding tools to a group
// never edits this one.
import type { BoundTool } from './context.ts';
import { handoffTools } from './tools/handoffs.ts';
import { inboxTools } from './tools/inbox.ts';
import { issueTools } from './tools/issues.ts';
import { meTools } from './tools/me.ts';
import { planningTools } from './tools/planning.ts';
import { teamTools } from './tools/team.ts';
import { viewTools } from './tools/views.ts';

export const TOOLS: readonly BoundTool[] = [
  ...meTools,
  ...issueTools,
  ...viewTools,
  ...planningTools,
  ...inboxTools,
  ...handoffTools,
  ...teamTools,
];
