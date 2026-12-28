import type { CallToolResult } from '@modelcontextprotocol/server';

/** A failure of the companion's own, as a tool answer. Everything given here is shown: paths from the roots only. */
export const failed = (message: string, more: Record<string, unknown> = {}): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: 'companion', message, ...more }) }],
});
