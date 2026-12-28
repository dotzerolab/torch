// One MCP server per request, built for the person who is calling: it names the product, carries the instructions and
// registers only the tools the token's scopes allow. This is the second fence of the scopes (the first is the 403 gate
// in the route): a tool the token may not use is not registered, so a call to it is an unknown tool.
//
// Every registered tool is wrapped the same way: validate (a refusal is in our own shape, `refused-arguments.ts`), run
// with the person's context, check the answer against its schema, log the call, and turn anything thrown into one
// generic answer.

import { McpServer } from '@modelcontextprotocol/server';
import type { ToolDefinition } from '@torch/mcp';
import type { McpCaller } from '../tokens/authenticate.ts';
import type { ToolBudget } from './budget.ts';
import type { McpCallOutcome, McpCallRow } from './calls.ts';
import type { BoundTool, ToolContext, ToolOutcome } from './context.ts';
import { describeError } from './context.ts';
import { RefusedArguments, refusingInShape } from './refused-arguments.ts';

export type RecordCall = (row: McpCallRow) => Promise<void>;

export type ToolServerDeps = {
  identity: { name: string; title: string; version: string };
  instructions: string;
  context: (caller: McpCaller) => ToolContext;
  record: RecordCall;
  /** The budget of each person (writes and scans), shared by every request of the process. */
  budget: ToolBudget;
  tools: readonly BoundTool[];
  /** Which tools this caller sees. By default: the ones whose scope the token holds. Only a test replaces it. */
  visible?: (caller: McpCaller, def: ToolDefinition) => boolean;
};

const GENERIC_FAILURE = {
  error: 'internal',
  message: 'The tool failed. Try again later.',
} as const;

const asText = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];

function toResult(outcome: ToolOutcome) {
  if (outcome.ok) {
    return {
      content: asText(outcome.data),
      structuredContent: outcome.data as Record<string, unknown>,
    };
  }
  return {
    isError: true,
    content: asText({
      error: outcome.error,
      message: outcome.message,
      ...(outcome.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: outcome.retryAfterSeconds }),
    }),
  };
}

export function createToolServer(deps: ToolServerDeps, caller: McpCaller): McpServer {
  const server = new McpServer(deps.identity, { instructions: deps.instructions });
  const visible = deps.visible ?? ((who, def) => who.scopes.includes(def.scope));

  for (const tool of deps.tools) {
    if (!visible(caller, tool.def)) continue;
    const { def } = tool;
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: refusingInShape(def.input),
        outputSchema: def.output,
        annotations: { ...def.hints, title: def.title },
      },
      async (args: unknown) => {
        // Refused before the budget: the call does not run. The route has already written it in the call log.
        if (args instanceof RefusedArguments) {
          return toResult({ ok: false, error: 'invalid_input', message: args.message });
        }
        const started = performance.now();
        let outcome: McpCallOutcome = 'ok';
        let result: ReturnType<typeof toResult>;
        try {
          // The budget of the person comes before the handler: a call over it does not run.
          const turn = deps.budget.take(caller, def);
          if (!turn.allowed) {
            outcome = 'rate_limited';
            result = toResult({
              ok: false,
              error: 'rate_limited',
              message: 'Too many calls in a short time. Try again later.',
              retryAfterSeconds: turn.retryAfterSeconds,
            });
          } else {
            const answer = await tool.run(deps.context(caller), args);
            outcome = answer.ok ? 'ok' : 'tool_error';
            result = toResult(answer);
          }
        } catch (error) {
          // The class, the code and the frames, never the message or the arguments (describeError).
          console.error(`mcp tool failed: ${def.name}: ${describeError(error)}`);
          outcome = 'error';
          result = toResult({ ok: false, ...GENERIC_FAILURE });
        }
        await deps.record({
          workspaceId: caller.actor.workspaceId,
          memberId: caller.actor.memberId,
          tokenId: caller.tokenId,
          grantId: caller.grantId,
          clientName: caller.clientName,
          tool: def.name,
          outcome,
          durationMs: Math.max(0, Math.round(performance.now() - started)),
        });
        return result;
      },
    );
  }
  return server;
}
