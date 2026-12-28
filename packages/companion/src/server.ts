// The companion as the application on the person's computer sees it: the tools of the instance, forwarded, under the
// name of the instance with "local".
import { type CallToolResult, Server } from '@modelcontextprotocol/server';
import { serverIdentity } from '@torch/mcp';
import type { CompanionConfig } from './config.ts';
import { COMPANION_VERSION, PROGRAM, type RemoteClient, RemoteError } from './remote.ts';

function localParagraph(config: CompanionConfig): string {
  const roots = config.roots.join(', ') || 'none yet: add one with --root';
  const saveDir = config.saveDir ?? 'a folder (none yet: add one with --save-dir)';
  return `This local companion can attach files from the folders it was allowed to read (${roots}) with handoff_send files, and save handoff_get packages into ${saveDir} with save_to. Ask the person before sending local files.`;
}

export const failed = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: 'companion', message }) }],
});

export function createCompanionServer(
  remote: RemoteClient,
  config: CompanionConfig,
  _deps: { fetch?: typeof fetch } = {},
): Server {
  const server = new Server(serverIdentity(`${remote.title} local`, COMPANION_VERSION), {
    capabilities: { tools: {} },
    instructions: `${remote.instructions}\n${localParagraph(config)}`,
  });

  server.setRequestHandler('tools/list', async () => ({ tools: await remote.listTools() }));

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args = {} } = request.params;
    try {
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
