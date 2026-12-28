#!/usr/bin/env node
// The program an application on the person's computer starts. Standard output carries the protocol and nothing else:
// every message of this program, and anything a library prints, goes to standard error.
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ConfigError, readCompanionConfig } from './config.ts';
import { COMPANION_VERSION, connectRemote, PROGRAM, RemoteError, versionNote } from './remote.ts';
import { createCompanionServer } from './server.ts';

console.log = console.info = console.debug = console.error;

const HELP = `${PROGRAM} ${COMPANION_VERSION}: a local MCP server (standard input and output) for one instance.

  COMPANION_TOKEN       a personal token of the instance (this variable only)
  COMPANION_SERVER_URL  the address of the instance (or --server <address>)
  COMPANION_ROOTS       folders files may be read from (or --root <folder>, several times)
  COMPANION_SAVE_DIR    folder packages are saved into (or --save-dir <folder>)

Without a folder, both are the folder it was started in, unless that is the home folder or above it.`;

const say = (text: string) => process.stderr.write(`${PROGRAM}: ${text}\n`);

function stop(text: string): void {
  say(text);
  process.exitCode = 1;
}

/** An unexpected error is named by its class alone: its message may hold an address or a path. */
function crashed(error: unknown): never {
  say(`stopped by an unexpected error (${error instanceof Error ? error.name : 'unknown'}).`);
  process.exit(1);
}

async function main(argv: string[]): Promise<void> {
  if (argv.includes('--help')) return void process.stderr.write(`${HELP}\n`);
  if (argv.includes('--version')) return void process.stderr.write(`${COMPANION_VERSION}\n`);
  try {
    const config = readCompanionConfig(process.env, argv);
    for (const note of config.notes) say(note);
    const remote = await connectRemote(config);
    const note = versionNote(remote.version, config.serverUrl);
    if (note) say(note);
    serveStdio(() => createCompanionServer(remote, config), {
      onerror: (error) => say(`protocol error (${error.name}).`),
    });
  } catch (error) {
    if (error instanceof ConfigError || error instanceof RemoteError) return stop(error.message);
    crashed(error);
  }
}

process.on('uncaughtException', crashed);
process.on('unhandledRejection', crashed);
await main(process.argv.slice(2));
