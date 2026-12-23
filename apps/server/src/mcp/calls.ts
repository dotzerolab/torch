// The call log (D3): one row per call, written after the call. Filled in the next step; the route and the tool wrapper
// already speak this row.
export type McpCallOutcome = 'ok' | 'tool_error' | 'refused' | 'rate_limited' | 'error';

export type McpCallRow = {
  workspaceId: string;
  memberId: string;
  tokenId: string;
  grantId: string | null;
  clientName: string;
  tool: string;
  outcome: McpCallOutcome;
  durationMs: number;
};
