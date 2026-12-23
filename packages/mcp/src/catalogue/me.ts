import { z } from 'zod';
import { defineTool } from '../define.ts';

/** Who the token acts as, in which workspace, with which teams and scopes: the first call a client makes. */
export const me = defineTool({
  name: 'me',
  title: 'Who am I',
  description:
    'The person this connection acts as: name, email and role, the workspace, the teams they can see (key and name), the scopes this connection holds and the name of the connected client.',
  scope: 'read',
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  input: z.object({}),
  output: z.object({
    member: z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(['owner', 'admin', 'member', 'guest']),
    }),
    workspace: z.object({ id: z.string(), name: z.string() }),
    teams: z.array(z.object({ id: z.string(), key: z.string(), name: z.string() })),
    scopes: z.array(z.enum(['read', 'write', 'handoffs', 'admin'])),
    client: z.string(),
  }),
});

export const meTools = [me] as const;
