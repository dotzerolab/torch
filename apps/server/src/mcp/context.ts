// What a tool handler is given and what it answers. A handler is bound to its definition once (`bindTool`) and is
// called by the endpoint with the person's own context: it never sees a request, a header or a token.
import { CUT_MARK, type ToolDefinition } from '@torch/mcp';
import type { z } from 'zod';
import type { Orm } from '../db.ts';
import type { FileStorage } from '../files/storage.ts';
import type { HandoffLimits } from '../handoffs/files/limits.ts';
import type { McpCaller } from '../tokens/authenticate.ts';

export type ToolContext = {
  orm: Orm;
  /** The person, as the database says right now, with client `mcp` and the name of the connected client. */
  actor: McpCaller['actor'];
  caller: McpCaller;
  /** Absent when the server runs without object storage (S3_ENDPOINT): tools that need it say so. */
  storage: FileStorage | undefined;
  handoffLimits: HandoffLimits;
  appUrl: string;
  now: () => Date;
};

/** A tool's answer: data for `structuredContent`, or a failure the client can read (`isError`), never a throw. */
export type ToolOutcome =
  | { ok: true; data: unknown }
  | { ok: false; error: string; message: string; retryAfterSeconds?: number };

export type BoundTool = {
  def: ToolDefinition;
  /** Validates the input against the definition, runs the handler and checks the answer against the output schema. */
  run(ctx: ToolContext, input: unknown): Promise<ToolOutcome>;
};

/** Whether any text in the arguments holds a NUL character (the database cannot store one, and answers with an error). */
export function hasNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some(hasNul);
  if (typeof value === 'object' && value !== null) return Object.values(value).some(hasNul);
  return false;
}

/**
 * The tool that has the whole of a text the arguments hold cut, or null. A list shows the start of a long text with a
 * mark; a text written back with that mark would replace the whole one with its start.
 */
export function cutTextIn(value: unknown): string | null {
  if (typeof value === 'string') return CUT_MARK.exec(value)?.[1] ?? null;
  if (typeof value !== 'object' || value === null) return null;
  for (const entry of Object.values(value)) {
    const found = cutTextIn(entry);
    if (found) return found;
  }
  return null;
}

export function bindTool<I extends z.ZodObject, O extends z.ZodType>(
  def: ToolDefinition<I, O>,
  handler: (ctx: ToolContext, input: z.output<I>) => Promise<ToolOutcome>,
): BoundTool {
  return {
    def,
    async run(ctx, input) {
      const parsed = def.input.safeParse(input);
      if (!parsed.success) {
        return { ok: false, error: 'invalid_input', message: 'The arguments are not valid.' };
      }
      // Text from outside: a NUL character is refused here, for every tool, before any service runs.
      if (hasNul(parsed.data)) {
        return {
          ok: false,
          error: 'invalid_input',
          message: 'A text must not contain a NUL character.',
        };
      }
      // Every tool that may change something, in one place and before anything runs.
      const whole = def.hints.readOnlyHint ? null : cutTextIn(parsed.data);
      if (whole) {
        return {
          ok: false,
          error: 'invalid_input',
          message: `This text was cut in a list: read the whole one with ${whole} first.`,
        };
      }
      const outcome = await handler(ctx, parsed.data);
      if (!outcome.ok) return outcome;
      // Only what the schema names leaves the server: a field a service added by accident is cut here, and an answer
      // that does not fit the schema is a bug that throws (the endpoint answers a generic error), never a leak.
      const checked = def.output.safeParse(outcome.data);
      if (!checked.success)
        throw new Error(`the answer of ${def.name} does not match its output schema`);
      return { ok: true, data: checked.data };
    },
  };
}

/** The Postgres code of a failure (`code` on the error or on the driver error Drizzle wraps); empty when there is none. */
export function errorCode(error: unknown): string {
  for (const candidate of [error, (error as { cause?: unknown } | undefined)?.cause]) {
    const code = (candidate as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string') return code;
  }
  return '';
}

/**
 * What may be logged about an error: its class, its Postgres code when it has one, and the frames of its stack. Never
 * its message: a database error's message carries the SQL and its parameters, and any error may carry what the person
 * sent.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'non-error thrown';
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 6)
    .join('\n');
  return [error.name, errorCode(error)].filter(Boolean).join(' ') + (frames ? `\n${frames}` : '');
}
