// The apps a person may want to connect, and the steps for each. This file and the `connectApp.client.*` texts are the
// only places in the web app that name a product (the label and the steps are catalog keys, so they are translated).
// `snippet` is something to type or paste, the same in every language; `{url}` is the address of the connector.

export type ConnectClient = {
  id: string;
  /** Catalog key of the name shown in the list. */
  labelKey: string;
  /** Catalog keys of the steps, in order. */
  steps: string[];
  /** A command or a piece of configuration to copy, with `{url}` where the address goes. */
  snippet?: string;
};

/** The generic steps come first: they fit any app that can add a remote server and sign in. */
export const CONNECT_CLIENTS: readonly ConnectClient[] = [
  {
    id: 'generic',
    labelKey: 'connectApp.client.generic',
    steps: [
      'connectApp.client.generic.step1',
      'connectApp.client.generic.step2',
      'connectApp.client.generic.step3',
    ],
  },
  {
    id: 'claude',
    labelKey: 'connectApp.client.claude',
    steps: [
      'connectApp.client.claude.step1',
      'connectApp.client.claude.step2',
      'connectApp.client.claude.step3',
    ],
  },
  {
    id: 'claudeCode',
    labelKey: 'connectApp.client.claudeCode',
    steps: ['connectApp.client.claudeCode.step1', 'connectApp.client.claudeCode.step2'],
    snippet: 'claude mcp add --transport http tracker {url}',
  },
  {
    id: 'cursor',
    labelKey: 'connectApp.client.cursor',
    steps: ['connectApp.client.cursor.step1', 'connectApp.client.cursor.step2'],
    snippet: '{ "mcpServers": { "tracker": { "url": "{url}" } } }',
  },
  {
    id: 'vscode',
    labelKey: 'connectApp.client.vscode',
    steps: ['connectApp.client.vscode.step1', 'connectApp.client.vscode.step2'],
    snippet: '{ "servers": { "tracker": { "type": "http", "url": "{url}" } } }',
  },
  {
    id: 'inspector',
    labelKey: 'connectApp.client.inspector',
    steps: ['connectApp.client.inspector.step1', 'connectApp.client.inspector.step2'],
    snippet: 'npx @modelcontextprotocol/inspector --server-url {url} --transport http',
  },
];
