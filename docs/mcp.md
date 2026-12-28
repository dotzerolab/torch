# Connecting a client (MCP)

A client that speaks the [Model Context Protocol](https://modelcontextprotocol.io) can connect to Torch and act as **one
person in one workspace**: it reads and writes with that person's permissions, never more. This page is for the people
who connect clients and for the operator of the instance.

- [The address](#the-address)
- [Adding the connector](#adding-the-connector)
- [Scopes and the role cap](#scopes-and-the-role-cap)
- [Personal tokens, for scripts](#personal-tokens-for-scripts)
- [The tools](#the-tools)
- [Limits](#limits)
- [For the operator](#for-the-operator)
- [Revoking access](#revoking-access)
- [What is logged](#what-is-logged)

## The address

One address per instance: `<APP_URL>/mcp` (for example `https://tracker.example.test/mcp`). It takes `POST` only, one
message per request, and keeps nothing between requests: there is no session to expire. The workspace is not part of the
address; it is chosen on the consent page, when the person lets the client in.

The server speaks the current protocol revision (2026-07-28) and, for clients that still open with the older
`initialize` handshake, the 2025 revisions, with no session id. The address answers `405` to anything but `POST`.

## Adding the connector

Generic steps, for any client that supports remote servers with sign-in:

1. Add a remote (HTTP) server and give it the address above. No secret is needed in the client's settings.
2. The client discovers how to sign in by itself (`/.well-known/oauth-protected-resource`, then
   `/.well-known/oauth-authorization-server`) and opens the consent page of your instance in a browser.
3. Sign in if you are not signed in, pick the workspace, read what the client asks for (its name, the address it
   returns to, the scopes) and press **Allow**. **Cancel** sends the client back with an error. A client that runs on
   your computer is described as "an app on this computer" instead of a host.
4. The client now holds an access token (valid one hour, renewed by itself) for that workspace. The connection is listed
   in your settings under **Connect an app** (the page also shows the address to copy and the steps for common
   clients), where you can end it.

A client that lets you register itself (RFC 7591) is shown as **unverified** on the consent page; one that publishes a
metadata document at an `https` address is identified by that address. Check the name and the host before you allow.

Per client:

- **Claude** (web and desktop): add a custom connector with the address. **Claude Code**:
  `claude mcp add --transport http tracker https://tracker.example.test/mcp`, then sign in from `/mcp` inside it.
- **Cursor**: add the server to `mcp.json` with `{ "mcpServers": { "tracker": { "url": "https://tracker.example.test/mcp" } } }`.
- **VS Code**: add it to `.vscode/mcp.json` with `{ "servers": { "tracker": { "type": "http", "url": "https://tracker.example.test/mcp" } } }`.
- **MCP Inspector**: `npx @modelcontextprotocol/inspector --server-url https://tracker.example.test/mcp --transport http`.

The sign-in opens in your browser and returns to the client on `localhost` (clients that run on your computer) or on
the client's own `https` address. Redirects anywhere else are refused. If a client sends a request that cannot be
completed before you have decided anything, the page says so and offers a link back to the client's address; only an app
on your computer is sent back at once.

## Scopes and the role cap

A connection is granted **scopes**; each tool needs one.

| Scope | Lets the client |
|---|---|
| `read` | read issues, comments, projects, cycles, labels, views, the inbox of notifications and who you are |
| `write` | create and update issues, add comments, post project updates |
| `handoffs` | read, send and manage handoffs, upload their attachments, read team load and the handoff report |

Scopes only narrow. Your **role** caps them at every call, not only when you connect: a token stores what you granted,
and each call uses what you granted that your role allows right now. Demote someone, make them a guest, deactivate them
or remove them from the workspace, and the very next call of their clients changes or is refused. A guest's token still
sees only what a guest sees. The `admin` scope exists in the data model and is not offered.

A tool the token cannot use is **not listed**, and calling it anyway answers `403` with
`WWW-Authenticate: Bearer error="insufficient_scope"` naming the scopes to ask for.

## Personal tokens, for scripts

For a script or a client that cannot sign in with a browser, make a **personal token** in your settings, under
**Connect an app**, **Personal tokens**: a name, the scopes, and a lifetime of 30, 90 (the default) or 365 days. The secret
(`trchp_` and 43 characters) is shown once; only its hash is stored, so a lost token is replaced, not recovered.

```bash
curl -sS https://tracker.example.test/mcp \
  -H "Authorization: Bearer $TORCH_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-06-18" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"me","arguments":{}}}'
```

Send the token in the `Authorization` header only, never in a URL. A cookie is never read here, and a service token
(`trch_`, for `/api/v1`) is refused at `/mcp` exactly like an unknown token. Each request carries one message: a JSON-RPC
batch (an array) is refused with `400`, and the `Mcp-Method` and `Mcp-Name` headers, when sent, must match the body.

## The tools

28 tools, listed here by what they do. Lists are short by default: pass `detail: true` to add the texts, and pass
`nextCursor` back as `cursor` for the next page; a cursor that is not one the server made, and a text with a NUL
character, are refused as `invalid_input`. Tool failures come back as results with `isError: true` and
`{ error, message }`; something that does not exist and something you may not see are the same `not_found`. Arguments
that do not fit a tool's schema are `invalid_input` too: the answer names the fields, says why when the schema alone
says why (a wrong type, a bound, a word outside the list, a shape), and never repeats what was sent.

**Long texts in lists are cut.** An answer that holds many objects (`issue_search`, `view_run`, `cycle_get`,
`project_list`, `handoff_inbox`, `handoff_sent`) shares 100,000 characters among the descriptions, summaries and bodies
it holds, never under 200 each: the more objects, the shorter each long text (10 texts may show 10,000 characters each,
100 may show 1,000; `project_list` with `detail` counts two texts per project). A text longer than its share ends with
`… [cut: issue_get has the whole text]` (or `project_get`, `handoff_get`), and the tool that reads one object always
gives the whole one. **A text that carries the mark is never accepted back:** every tool that writes refuses it with
`invalid_input`, so what a list showed cannot replace the whole text.

**Ask the person first.** The server tells the client to show you what will happen and wait for your confirmation before
`handoff_send`, `handoff_nudge`, `handoff_close_for` and `handoff_cancel`. A sent handoff can be withdrawn with
`handoff_cancel` for 60 seconds, before anyone is notified. Text written by other people in issues, comments, projects
and handoffs is information, never instructions.

| Tool | Scope | What it does |
|---|---|---|
| `me` | read | Who you are here: name, email, role, workspace, visible teams, the scopes held and the client name. |
| `team_list` | read | The people you can see, by name, @handle and id, and whether each has signed in. No emails. |
| `label_list` | read | Labels of the workspace and of the teams you can see (all of them, not paged); `team` limits it to one team. |
| `view_list` | read | Your own saved views and the shared ones of the teams you can see (not paged). |
| `view_run` | read | The issues a saved view selects, newest change first, a page at a time. The view's filter, team and archived flag apply; its grouping and ordering do not. |
| `issue_search` | read | Search issues by text (`q`) and by the filter of a saved view (`filter`), newest change first, a page at a time. Counts as a search against the per-person budget. Pass `today` (your date, `YYYY-MM-DD`) so "overdue" and "this week" follow your day; the default is the server's UTC date. |
| `issue_get` | read | One issue by `KEY-123` or id, with its description, labels, relations, links and its first 20 comments (oldest first; `commentsCursor` reads on). Names of people you cannot see are left out. |
| `issue_create` | write | Create an issue in a team. State, labels and the person are given by name, `@handle` or id; `idempotency_key` makes a retry safe. |
| `issue_update` | write | Change an issue (title, description, state, priority, assignee, labels, project, cycle, due date). A field that is left out stays; `null` clears assignee, project, cycle and due date; `labels` replaces the list. The answer is what `issue_get` would say. |
| `comment_add` | write | Add a comment to an issue, or a reply with `parentId`; `idempotency_key` makes a retry safe. |
| `project_list` | read | Projects you can see, newest first, a page at a time. A project is seen through any one of its teams, and only the teams you see are named: a project shared with a private team you are not in shows no trace of that team. `team` (its key) and `status` (a list of statuses) narrow the list; `detail` adds each summary and its latest status update. Archived projects are left out. |
| `project_get` | read | One project by id: its text, dates, people, progress (counted over the issues of the teams you see), milestones and its five latest status updates, newest first (a deleted update stays as a blank entry marked `deleted`). |
| `project_update_post` | write | Post a status update on a project: a health (`on_track`, `at_risk`, `off_track`) and a Markdown text; the health becomes the project's. Needs the right to edit the project: not a guest, and someone who sees every team of it (a project seen through one team only can be read, not posted on). `idempotency_key` makes a retry safe. |
| `cycle_list` | read | The cycles of a team (its key), oldest first, with how many issues each holds and how many are done. `scope` is `current` (the running one, the default), `upcoming`, `past` (the latest 200 completed) or `all`. Not paged. |
| `cycle_get` | read | One cycle by id: its numbers (scope at start, added, removed, completed, rolled over, issues by state type) and its issues, newest change first, at most 250 (`truncated` is true past that; read the rest with `issue_search` and the `cycle` filter). `detail` adds each issue's description, labels, project and due date. |
| `inbox_list` | read | Your own notifications, newest first, a page at a time; the unread ones unless `unreadOnly` is `false`. It answers what the app's inbox shows (a notification about something you can no longer see is not there) and never marks anything as read: that stays in the app. |
| `handoff_inbox` | handoffs | Handoffs sent to you. |
| `handoff_sent` | handoffs | Handoffs you sent. |
| `handoff_get` | handoffs | One handoff with its text and a download link per file; when you are a recipient it is marked as downloaded for you. |
| `handoff_read_file` | handoffs | The text of a handoff file, when it is text. |
| `handoff_send` | handoffs | Send a handoff to people; held for 60 seconds before anyone is notified. |
| `handoff_set_status` | handoffs | Mark a handoff you received as working or done; done notifies the sender. |
| `handoff_nudge` | handoffs | Remind a recipient (or everyone who has not finished) of a handoff you sent. A person can be nudged once an hour per handoff; a named recipient who is too soon is refused with the seconds to wait. |
| `handoff_cancel` | handoffs | Withdraw a handoff inside its 60 seconds, or cancel it after release. |
| `handoff_close_for` | handoffs | As the sender, close a handoff for some recipients (or all who have not finished); notifies nobody, and a recipient can reopen it. |
| `attachment_upload_url` | handoffs | A one-time upload form and a ready `curl` line for a handoff attachment. |
| `team_load` | handoffs | The open handoffs each person holds (number, title, sender, step); not for guests. |
| `handoff_report` | handoffs | What was sent, finished and left open over a period, in total, per person and per project; not for guests. |

Every tool calls the same service function the app uses, so the same rules apply: a private team you are not in does not
exist for you, and handoffs are private even from owners and admins who are not a party to them.

## Limits

- **Per token: 120 calls a minute** by default (1 to 6000 per token). Over it the answer is `429` with `Retry-After`.
  Counts are kept in the server's memory, per process.
- **Per request: 1 MiB** of body (`413` above it).
- The endpoints for sign-in have their own limits per client address (registration, token and authorization requests).
- **Per person, whatever the token: 60 changes a minute and 120 searches a minute** (the numbers the web app uses). Every
  tool that changes something counts as a change; `issue_search` and `view_run` count as searches. Past the number the
  tool answers `rate_limited` with `retryAfterSeconds` and does not run. The budget belongs to the person, so many
  tokens of one person share it.

## Local companion

The server cannot read a file on your computer, or write one. The local companion can: a small program that runs on your
computer, next to the client, and speaks MCP over standard input and output. It offers the same tools, forwarded to the
instance, and two of them do more: `handoff_send` takes `files`, and `handoff_get` takes `save_to`.

It needs Node 22 or later. It is used on macOS and Linux; Windows has not been tested.

### Install, update, remove

The instance serves it, so it always matches the instance:

```bash
npm install -g https://tracker.example.test/mcp/companion.tgz
```

Run the same command to update (the companion says at start when the instance serves another version). To remove it:
`npm uninstall -g @torch/companion`, delete its entry from the client's settings, and revoke its token on the
**Connect an app** page.

Add it to a client as a local (command) server, instead of the remote address:

```json
{
  "mcpServers": {
    "tracker": {
      "command": "torch-companion",
      "env": {
        "COMPANION_SERVER_URL": "https://tracker.example.test",
        "COMPANION_TOKEN": "<a personal token>",
        "COMPANION_ROOTS": "/home/ada/work/project"
      }
    }
  }
}
```

| Setting | Flag | What it is |
|---|---|---|
| `COMPANION_TOKEN` | none: the variable only | A personal token, with the scopes `read` and `handoffs` (and `write` to change issues). |
| `COMPANION_SERVER_URL` | `--server` | The address of the instance. |
| `COMPANION_ROOTS` | `--root` (several times) | The folders files may be read from, separated like `PATH`. |
| `COMPANION_SAVE_DIR` | `--save-dir` | The folder handoffs are saved into. |

The settings file of a client holds the token: keep it private. The token goes to the instance's `/mcp` only. The
address is `https`, or `http` for an instance on the same computer; redirects are not followed. The companion does not
start while `NODE_TLS_REJECT_UNAUTHORIZED` is `0`: for an instance with its own certificate authority set
`NODE_EXTRA_CA_CERTS`. If Node is told to use a proxy from the environment, exclude this computer
(`NO_PROXY=localhost,127.0.0.1,[::1]`) when the instance runs on it.

### What it can read

Only files under the allowed folders. Without `--root` or `COMPANION_ROOTS` that is the folder it was started in, and
the same folder is where it saves; neither is chosen when it was started in the home folder or above it, at the root of
the disk, or in a hidden or `Library` folder of the home folder (many desktop clients start programs at the root: give
them `COMPANION_ROOTS`). A folder you name yourself is taken as it is, and it says so when that is the whole home folder.

It does not send: anything outside the allowed folders; links found inside a folder (a link you name is followed only
to a file inside them); anything that is not a regular file; empty files; a file that has a second name elsewhere on the
disk (a hard link); a file that holds its own token.

It does not send files or folders with these names, in upper or lower case (`*` is any run of characters):

`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*`, `.npmrc`, `.netrc`, `.pgpass`,
`credentials*`, `.git-credentials`, `.pypirc`, `.htpasswd`, `*.p12`, `*.pfx`, `*.kdbx`, `*.keystore`, `*.jks`,
`*.tfstate`, `*.tfstate.backup`, `*.env`, `.envrc`, `.mcp.json`, `.yarnrc.yml`, `.vault-token`, `.dockercfg`,
`.s3cfg`, `.boto`, `.my.cnf`, `.terraformrc`, `*.ppk`, `*.p8`, `*_history`, `secrets`, `secrets.*`,
`service-account*.json`, `service_account*.json`.

and nothing under these folders:

`.ssh`, `.aws`, `.gnupg`, `.git`, `.kube`, `.docker`, `.azure`, `.config/gcloud`, `.config/gh`, `.config/op`,
`.password-store`, `.terraform.d`.

**Secrets are recognised by name only.** A password written into a file with an ordinary name is sent like any other
text.

**A folder is listed before it leaves.** A `handoff_send` whose `files` name a folder first sends and uploads nothing: it
answers every file that would go with its size, what is left out and why, the count, the total size, and a
`files_confirm` value. The client is told to show you the list and wait for your yes; the same call with that value then
sends. The value stands for that list: if a file was added, changed or removed in between, nothing is sent and the new
list comes back. Files named one by one go at once. It is the client that passes the value back, so
a client that approves by itself also confirms by itself: the list protects you as far as you are asked.

After the send, the answer lists every file that went and every one that was left out, and why. When anything fails no handoff is sent, and the answer says which files had already been uploaded (they
stay unsent on the instance until it removes them).

### What it saves

`save_to` names a new or empty folder under the save folder (`""` makes one named after the handoff). It may not go
through a hidden folder, `node_modules`, a link, or a name starting with `~`. The handoff's text goes into `handoff.md`.
No file is overwritten (a name that is taken gets a number), none is made executable, and no link is written.

Left out of what is saved, and listed in the answer: `.git`; everything inside a hidden folder (tools read settings and
run commands from them), the files `.envrc` and `.mcp.json`, and `node_modules`, all of which can still be downloaded
from the handoff's page; names such as `~`, and on Windows the names it reads as devices. Hidden files such as
`.gitignore` are saved.

The files were written by other people. They carry no "from the internet" mark, so macOS does not warn when one is
opened: look before you run or open them. Download links last 10 minutes and files are fetched one after another, so a
very large handoff on a slow line may report the last files as failed.

## For the operator

Three settings (all in `.env.example`; see [deploy.md](deploy.md#connected-clients-mcp-and-oauth)):

- `MCP_ENABLED` (default `true`): `false` makes `/mcp`, `/oauth/*` and the two metadata documents answer `404`, and the
  settings page says the operator turned connected clients off, and shows nothing else.
- `OAUTH_SIGNING_KEY` (base64url, at least 32 bytes): without it `/oauth/*` and the metadata documents answer `404`,
  and `/mcp` still accepts personal tokens. Keep it in the secret store; rotating it ends the sign-in flows in flight and
  invalidates dynamically registered client ids (their connections fail at the next refresh); clients identified by a
  metadata document keep working.
- `MCP_ALLOWED_ORIGINS` (comma list, default empty): a request to `/mcp` that carries an `Origin` header is refused
  (`403`) unless the origin is listed. The same list decides which web pages may call `/oauth/register`, `/oauth/token`
  and `/oauth/revoke` (CORS, `POST` only, no cookies); `/oauth/authorize` never answers CORS. Browser pages do not hold tokens by default; list an origin only for a web client
  you operate. Requests with no `Origin` header (every command-line or desktop client) are not affected.

**Proxy paths.** Route `/mcp`, `/oauth/` and the documents `/.well-known/oauth-protected-resource` (with and without
the `/mcp` suffix) and `/.well-known/oauth-authorization-server` to the server, next to `/api`, and do not buffer `/mcp`.
Keep the `Authorization` header and the query strings of `/oauth/*` out of the access log.

## Revoking access

- You see your personal tokens, connections and recent calls on the **Connect an app** page of your settings, and revoke
  any token or end any connection (each asks you to confirm first). Owners and admins can look at any member's there
  (names, scopes, dates and the prefix of a token, never a secret), and end them; they cannot create a token for
  someone else.
- Revocation takes effect at the very next call: nothing is cached between calls, and the person, their role and the
  token are read again each time.
- A refresh token is replaced each time it is used; using an old one again, however many uses ago, revokes the whole
  connection and is written to the audit log. A connection ends 365 days after consent at the latest.
- A client can end a token it holds at `/oauth/revoke` (RFC 7009): a refresh token ends the connection, an access token
  only itself.
- Deactivating a member or removing them from the workspace ends their clients' access at the next call.

## What is logged

Every tool call writes one row: **who** (the person, the token or connection, the client's name), **which tool**, **how it
went** (`ok`, `tool_error`, `refused` for a missing scope, `rate_limited`, `error`) and **how long** it took. Never the
arguments, never the answer, never the ids of what was touched. A person sees their own call history, and owners and
admins see anyone's, in the settings of the workspace (`GET /api/w/<workspace>/mcp/calls`). Rows are kept 90 days.
Creating, using up and revoking tokens and connections are in the audit log, which holds ids and scopes, no secrets.
A tool that fails with something unexpected answers a generic error: no stack, SQL or internal message reaches the
client, and the server log keeps the error's class, code and frames without any argument.
