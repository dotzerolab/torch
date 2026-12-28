// Every way a person reaches what an import brought: the REST reads of the app, the shapes of the sync service, the
// search, the tools of a connected client, the files in the texts and the report of the import. Each is asked for
// everything there is, id by id, by one person; what comes back is what that person can reach, said as the marks of the
// marked world found in the answers.
//
// The routes are read from the app itself: a read route added later is swept too, or fails here until it says how.
import {
  attachment,
  comment,
  cycle,
  document,
  embeddedFile,
  externalRef,
  handoff,
  importRun,
  initiative,
  issue,
  project,
  savedView,
  team,
} from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { listRoutes } from '../../app.ts';
import { connectMcp } from '../mcp.ts';
import { makePersonalToken } from '../member-tokens.ts';
import { MARK } from './marked.ts';
import type { Move, Who } from './move.ts';

export const DOORS = ['rest', 'sync', 'search', 'mcp', 'files', 'report'] as const;
export type Door = (typeof DOORS)[number];

/** The marks one person reaches through each door; `rest` keeps the management directory apart (`directory`). */
export type Reach = Record<Door | 'directory', Set<string>>;

const nothing = () => '00000000-0000-4000-8000-000000000000';

async function idsOf(m: Move) {
  const { orm, w } = m;
  const pick = async (table: typeof team | typeof issue) =>
    (await orm.select({ id: table.id }).from(table).where(eq(table.workspaceId, w))).map(
      (r) => r.id,
    );
  return {
    teamId: await pick(team),
    issueId: await pick(issue),
    commentId: await pick(comment as never),
    documentId: await pick(document as never),
    projectId: await pick(project as never),
    initiativeId: await pick(initiative as never),
    cycleId: await pick(cycle as never),
    viewId: await pick(savedView as never),
    attachmentId: [...(await pick(attachment as never)), nothing()],
    handoffId: [...(await pick(handoff as never)), nothing()],
    fileId: await pick(embeddedFile as never),
    runId: await pick(importRun as never),
  };
}

/** Reads that take a query to answer with everything; every other read is asked as it is. */
function queriesOf(path: string, ids: Awaited<ReturnType<typeof idsOf>>): string[] {
  const perTeam = ids.teamId.map((id) => `?teamId=${id}`);
  if (path.endsWith('/issues'))
    return [
      '?limit=100&includeArchived=true&include=description',
      ...ids.teamId.map((id) => `?limit=100&includeArchived=true&include=description&teamId=${id}`),
    ];
  if (path.endsWith('/projects')) return ['?limit=200&includeArchived=true'];
  if (path.endsWith('/initiatives') || path.endsWith('/documents'))
    return ['?includeArchived=true'];
  if (path.endsWith('/views') || path.endsWith('/templates') || path.endsWith('/labels'))
    return ['', ...perTeam];
  if (path.endsWith('/members') || path.endsWith('/settings')) return [''];
  return [''];
}

const marksIn = (into: Set<string>, text: string) => {
  for (const found of text.match(MARK) ?? []) into.add(found);
};

/** The source id of the object each imported row stands for, by its id here. */
export async function sourceIds(m: Move): Promise<Map<string, string>> {
  const refs = await m.orm
    .select({ id: externalRef.subjectId, externalId: externalRef.externalId })
    .from(externalRef)
    .where(eq(externalRef.workspaceId, m.w));
  return new Map(refs.map((r) => [r.id, r.externalId]));
}

export async function reachOf(
  m: Move,
  who: Who,
  terms: readonly string[],
  markOf: (sourceId: string) => string,
): Promise<Reach> {
  const reach = {
    rest: new Set<string>(),
    sync: new Set<string>(),
    search: new Set<string>(),
    mcp: new Set<string>(),
    files: new Set<string>(),
    report: new Set<string>(),
    directory: new Set<string>(),
  };
  const ids = await idsOf(m);
  const read = async (door: keyof Reach, path: string) => {
    const res = await m.call(who, 'GET', path);
    // A refusal says nothing about the object; a broken route would make this sweep say nothing about anything.
    // 400 is a question the route does not take: the sweep would read nothing there and look safe.
    if (res.status >= 500 || res.status === 400)
      throw new Error(`${who} GET ${path} answered ${res.status}: ${res.text}`);
    if (res.status === 200) marksIn(reach[door], res.text);
    return res;
  };

  // ---- the REST reads and the shapes, from the routes of the app
  for (const route of listRoutes(m.app.app)) {
    if (route.method !== 'GET') continue;
    const sync = route.path.startsWith('/api/sync/');
    if (!sync && !route.path.startsWith('/api/w/:workspaceId/')) continue;
    // The files, the search and the report are doors of their own, below.
    if (/\/(files\/:fileId|search|import(\/.*)?)$|\/import\//.test(route.path)) continue;
    const path = route.path.replace(':workspaceId', m.w);
    const param = /:(\w+)/.exec(path)?.[1];
    const door = sync ? 'sync' : path.endsWith('/admin/teams') ? 'directory' : 'rest';
    const paths = param
      ? (() => {
          // A handoff's file is never an imported one: any id shows that the route refuses.
          const list = path.includes('/handoff-files/')
            ? [nothing()]
            : ids[param as keyof typeof ids];
          if (!list) throw new Error(`the sweep does not know the parameter of ${route.path}`);
          return list.map((id) => path.replace(`:${param}`, id));
        })()
      : [path];
    for (const one of paths)
      for (const query of queriesOf(one, ids)) await read(door, `${one}${query}`);
  }

  // ---- the search, once for each title the source holds
  m.app.clock.current = new Date(m.app.clock.current.getTime() + 61_000);
  for (const term of terms) {
    const res = await read('search', `${m.base}/search?includeArchived=true&limit=50&q=${term}`);
    if (res.status !== 200) throw new Error(`search answered ${res.status}: ${res.text}`);
  }

  // ---- the files of the texts: a redirect means the person may open it, and names the object that holds it
  const sources = await sourceIds(m);
  const files = await m.orm
    .select({ id: embeddedFile.id, ownerId: embeddedFile.ownerId })
    .from(embeddedFile)
    .where(eq(embeddedFile.workspaceId, m.w));
  for (const file of files) {
    const res = await m.call(who, 'GET', `${m.base}/files/${file.id}`);
    if (res.status === 302) reach.files.add(markOf(sources.get(file.ownerId) ?? file.ownerId));
    else if (res.status !== 404) throw new Error(`a file answered ${res.status}`);
  }

  // ---- the report of the import: state, every run, every page of its notes
  await read('report', `${m.base}/import`);
  for (const runId of ids.runId) {
    await read('report', `${m.base}/import/runs/${runId}`);
    let cursor: string | null = null;
    do {
      const res: Awaited<ReturnType<typeof read>> = await read(
        'report',
        `${m.base}/import/runs/${runId}/notes${cursor ? `?cursor=${cursor}` : ''}`,
      );
      cursor = res.status === 200 ? res.json<{ nextCursor: string | null }>().nextCursor : null;
    } while (cursor);
  }

  // ---- a connected client of this person, with the right to read
  const token = await makePersonalToken(m.db, m.fixture, {
    memberId: m.idOf(who),
    scopes: ['read'],
    name: `sweep ${reach.mcp.size} ${crypto.randomUUID()}`,
  });
  const client = await connectMcp(m.app.app, token.secret, { url: `${m.app.origin}/mcp` });
  // A refusal (not found, not allowed) is an answer that holds nothing; arguments the tool does not take are a mistake of
  // the sweep, which would otherwise read nothing and look safe.
  const ask = async (name: string, args: Record<string, unknown>) => {
    const answer = await client.callTool({ name, arguments: args });
    const text = JSON.stringify(answer);
    if (text.includes('Input validation')) throw new Error(`${name}: ${text}`);
    if (answer.isError !== true) marksIn(reach.mcp, text);
  };
  const listed = (await client.listTools()).tools.map((t) => t.name);
  const asked = new Set<string>();
  const each = async (name: string, calls: Record<string, unknown>[]) => {
    asked.add(name);
    for (const args of calls) await ask(name, args);
  };
  await each('me', [{}]);
  await each('inbox_list', [{ limit: 50 }]);
  await each('team_list', [{}]);
  await each('label_list', [{}, ...ids.teamId.map((team) => ({ team }))]);
  await each('view_list', [{}, ...ids.teamId.map((team) => ({ team }))]);
  await each(
    'view_run',
    ids.viewId.map((view) => ({ view, detail: true })),
  );
  await each('project_list', [{ limit: 50, detail: true }]);
  await each(
    'project_get',
    ids.projectId.map((one) => ({ project: one })),
  );
  await each(
    'cycle_list',
    ids.teamId.map((team) => ({ team })),
  );
  await each(
    'cycle_get',
    ids.cycleId.map((one) => ({ cycle: one, detail: true })),
  );
  await each('issue_search', [
    { includeArchived: true, limit: 50, detail: true },
    ...ids.teamId.map((team) => ({ team, includeArchived: true, limit: 50, detail: true })),
  ]);
  await each(
    'issue_get',
    ids.issueId.map((ref) => ({ ref })),
  );
  await client.close();
  const forgotten = listed.filter((name) => !asked.has(name));
  if (forgotten.length > 0) throw new Error(`tools the sweep does not call: ${forgotten}`);

  return reach;
}
