// A world for the handoff tool tests: one workspace, the real app with an in-memory storage and a movable clock, and a
// connected client per person on demand. Tests call tools as a person and read the database straight.
import type { Client } from '@modelcontextprotocol/client';
import { event, notification } from '@torch/shared/db/schema';
import type { McpScope } from '@torch/shared/mcp-scopes';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db.ts';
import { createFakeStorage } from '../../files/fake-storage.ts';
import { releaseDue } from '../../handoffs/release.ts';
import { createAuthTestApp } from '../../test/auth-app.ts';
import { createWorkspaceFixture } from '../../test/fixtures.ts';
import type { Who } from '../../test/issue-helpers.ts';
import { callTool, connectMcp, makeMcpToken } from '../../test/mcp.ts';

export const OCTET = 'application/octet-stream';

export type ToolAnswer = { isError: boolean; data: unknown };

/** The data of an answer as an object (a test that reads fields it has just checked exist). */
// biome-ignore lint/suspicious/noExplicitAny: a test reads fields of an answer it has just shaped.
export const asObject = (answer: ToolAnswer) => answer.data as Record<string, any>;

export async function handoffWorld(db: Db, opts: { at?: Date } = {}) {
  const f = await createWorkspaceFixture(db.orm);
  const storage = createFakeStorage();
  const t = createAuthTestApp(db, { files: storage });
  if (opts.at) t.clock.current = opts.at;
  const clients: Client[] = [];
  const connected = new Map<string, Client>();

  /** A client of `who` holding `scopes` (read and handoffs by default). One client per person and scope set. */
  async function clientOf(who: Who, scopes: McpScope[] = ['read', 'handoffs']) {
    const key = `${who}:${scopes.join(',')}`;
    const known = connected.get(key);
    if (known) return known;
    const secret = await makeMcpToken(db, { member: who, scopes, workspace: f });
    const client = await connectMcp(t.app, secret);
    clients.push(client);
    connected.set(key, client);
    return client;
  }

  /** Calls a tool as a person. */
  async function call(who: Who, tool: string, args: Record<string, unknown> = {}) {
    return callTool(await clientOf(who), tool, args);
  }

  const cookies = new Map<Who, string>();
  /** A call of the web app's own API as a person signed in with a session (the other door to the same services). */
  async function rest(
    who: Who,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    let cookie = cookies.get(who);
    if (!cookie) {
      cookie = (await t.signIn(f.members[who].email as string)).cookie;
      cookies.set(who, cookie);
    }
    return t.request(method, `/api/w/${f.workspaceId}${path}`, body, { cookie, headers });
  }

  /** Moves the server clock `seconds` ahead of where it is. */
  const advance = (seconds: number) => {
    t.clock.current = new Date(t.clock.current.getTime() + seconds * 1000);
  };

  /** Lets the 60-second window close and runs the release job, as the server does every few seconds. */
  async function release() {
    advance(61);
    await releaseDue(db.orm, { now: t.now, workspaceId: f.workspaceId });
  }

  /** One run of the release job at the current time, without moving the clock. */
  const release0 = () => releaseDue(db.orm, { now: t.now, workspaceId: f.workspaceId });

  const eventsOf = (type: string) =>
    db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, f.workspaceId), eq(event.type, type)));
  const notifications = () =>
    db.orm.select().from(notification).where(eq(notification.workspaceId, f.workspaceId));

  /** Puts the bytes where the browser would after the form of an upload: the staging key the form names. */
  const putUpload = (upload: { fields?: Record<string, string> }, bytes: Uint8Array) => {
    storage.put(upload.fields?.key ?? '', bytes, OCTET);
  };

  async function close() {
    for (const client of clients) await client.close();
  }

  return {
    db,
    f,
    storage,
    t,
    call,
    rest,
    clientOf,
    advance,
    release,
    release0,
    eventsOf,
    notifications,
    putUpload,
    close,
  };
}
export type HandoffWorld = Awaited<ReturnType<typeof handoffWorld>>;
