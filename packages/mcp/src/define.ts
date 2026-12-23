// What a tool is, as data. The server binds a handler to each definition (apps/server/src/mcp); the catalogue itself
// has no server imports, so a client can import the same definitions.
import type { z } from 'zod';

/** The scope a token must hold to call a tool; the same words as the OAuth scopes. */
export type ToolScope = 'read' | 'write' | 'handoffs';

/**
 * The four behaviour hints of a tool. All four are required: the protocol's own defaults (`destructiveHint: true`,
 * `openWorldHint: true`) must never apply because someone left a field out.
 */
export type ToolHints = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  /** True when the call notifies or reaches other people. */
  openWorldHint: boolean;
};

export type ToolDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodType = z.ZodType> = {
  name: string;
  title: string;
  description: string;
  scope: ToolScope;
  hints: ToolHints;
  input: I;
  output: O;
};

/** Returns the definition as written, typed: one place that checks the shape of every tool. */
export function defineTool<I extends z.ZodObject, O extends z.ZodType>(
  def: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  return def;
}
