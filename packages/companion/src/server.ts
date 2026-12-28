// The companion as the application on the person's computer sees it: the tools of the instance, forwarded, under the
// name of the instance with "local".
import { Server, type Tool } from '@modelcontextprotocol/server';
import { serverIdentity } from '@torch/mcp';
import { z } from 'zod';
import type { CompanionConfig } from './config.ts';
import { createSaver, GET_NOTE, getInput, getOutput } from './get.ts';
import { COMPANION_VERSION, PROGRAM, type RemoteClient, RemoteError } from './remote.ts';
import { failed } from './results.ts';
import { createSender, SEND_NOTE, sendInput, sendOutput } from './send.ts';

function localParagraph(config: CompanionConfig): string {
  const roots = config.roots.join(', ') || 'none yet: add one with --root';
  const saveDir = config.saveDir ?? 'a folder (none yet: add one with --save-dir)';
  return `This local companion can attach files from the folders it was allowed to read (${roots}) with handoff_send files, and save handoff_get packages into ${saveDir} with save_to. Ask the person before sending local files.`;
}

const schema = (input: z.ZodType, io: 'input' | 'output') =>
  z.toJSONSchema(input, { io }) as Tool['inputSchema'];

/** The two tools that do more here than on the instance; every other one is listed as it is. */
const EXTENDED: Record<string, { note: string; input: z.ZodType; output: z.ZodType }> = {
  handoff_send: { note: SEND_NOTE, input: sendInput, output: sendOutput },
  handoff_get: { note: GET_NOTE, input: getInput, output: getOutput },
};

function extended(tool: Tool): Tool {
  const more = EXTENDED[tool.name];
  if (!more) return tool;
  return {
    ...tool,
    description: `${tool.description} ${more.note}`,
    inputSchema: schema(more.input, 'input'),
    outputSchema: schema(more.output, 'output'),
  };
}

export function createCompanionServer(
  remote: RemoteClient,
  config: CompanionConfig,
  deps: { fetch?: typeof fetch } = {},
): Server {
  const send = createSender(remote, config, deps);
  const save = createSaver(remote, config, deps);
  const server = new Server(serverIdentity(`${remote.title} local`, COMPANION_VERSION), {
    capabilities: { tools: {} },
    instructions: `${remote.instructions}\n${localParagraph(config)}`,
  });

  server.setRequestHandler('tools/list', async () => ({
    tools: (await remote.listTools()).map(extended),
  }));

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args = {} } = request.params;
    try {
      if (name === 'handoff_send' && args.files !== undefined) {
        const { files, ...rest } = args;
        if (!Array.isArray(files) || files.length > 0) return await send(args);
        return await remote.callTool(name, rest);
      }
      if (name === 'handoff_get' && args.save_to !== undefined) return await save(args);
      return await remote.callTool(name, args);
    } catch (error) {
      if (error instanceof RemoteError) return failed(error.message);
      process.stderr.write(
        `${PROGRAM}: ${name} failed (${error instanceof Error ? error.name : 'unknown'})\n`,
      );
      return failed('The local companion failed.');
    }
  });

  return server;
}
