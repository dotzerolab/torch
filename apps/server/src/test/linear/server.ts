// A stand-in for Linear's GraphQL API that runs on this machine, for tests only. It executes our own documents against
// the subset of the public schema (`import/linear/schema-subset.graphql`) with plain resolvers over an invented world
// (`fixtures.ts`), so filters, paging, archived objects and what a key can see behave the way the documents expect.
// It can also be made to fail in the ways a real service does (limits, bad gateways, redirects, slow or cut answers).
//
// It listens on the loopback address and nowhere else, and refuses to start on any other address.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import {
  buildSchema,
  execute,
  GraphQLError,
  type GraphQLFieldResolver,
  getOperationAST,
  parse,
  validate,
} from 'graphql';
import type { ImportHttp } from '../../import/phase.ts';
import { estimateComplexity } from './complexity.ts';
import type { LinearWorld, Rec, WorldFile } from './fixtures.ts';

const schema = buildSchema(
  readFileSync(new URL('../../import/linear/schema-subset.graphql', import.meta.url), 'utf8'),
);

/** The limits Linear documents for a personal key. */
const REQUESTS_PER_HOUR = 2_500;
const POINTS_PER_HOUR = 3_000_000;
const HOUR_MS = 3_600_000;
const MAX_POINTS_PER_QUERY = 10_000;
const MAX_PAGE = 250;
const DEFAULT_PAGE = 50;
const FILES_SCHEME = 'FILES://';

export type RecordedRequest = {
  /** 1 for the first request the stand-in received. */
  n: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  operation: 'query' | 'mutation' | 'subscription' | 'unknown';
  variables: Record<string, unknown>;
  remoteAddress: string | undefined;
  /** The status the stand-in answered with, once it has. */
  status?: number;
};

export type Fault =
  | { status: number; body?: string; headers?: Record<string, string> }
  | { rateLimited: { retryAfter?: number | string } }
  | { redirect: string }
  | { delayMs: number }
  | { slowBody: { chunks: number; gapMs: number } }
  | { destroy: true }
  | { echo: { status: number; text?: string } }
  | { partial: true }
  | { quota: { requestsRemaining?: number; complexityRemaining?: number; resetInMs?: number } }
  | { tooBig: number }
  | { badJson: true };

export type Faults = {
  /** Called for each request before it is handled; the fault it returns is applied to that request. */
  intercept?: (request: RecordedRequest) => Fault | undefined;
  /** Called once an answer has been sent: the place to change the world "while somebody reads". */
  afterAnswer?: (request: RecordedRequest) => void;
  /** The clock of the rate-limit headers. */
  now?: () => number;
  /** Every page ends this many items before its last one, so the next page starts with objects already seen. */
  overlap?: number;
  /** Any `after` is refused as an unknown cursor: always (`true`), or for that many requests that carry one. */
  expireCursors?: boolean | number;
};

export type FakeLinear = {
  http: ImportHttp;
  /** The address of the API. */
  url: string;
  requests: RecordedRequest[];
  fileRequests: RecordedRequest[];
  world: LinearWorld;
  faults: Faults;
  keys: {
    /** A key of the owner of the workspace: sees every team. */
    owner: string;
    /** A key of a member of public teams only. */
    outsider: string;
    /** A new key for a person of the world, optionally limited to some teams. */
    for(user: string, options?: { teamIds?: string[] }): string;
  };
  fileUrl(name: string): string;
  /** The port of the files host. */
  filesPort: number;
  stop(): Promise<void>;
};

/** True for 127.0.0.0/8, `::1` and the same addresses written as IPv4-mapped IPv6. */
/** Where a stand-in serving its files over TLS listens, as another process is told it. */
export type StandInAddress = { apiUrl: string; ca: string; port: number; host: string };

/** How the import reaches it: the name of the files leads to this machine and this port, and only that name does. */
export function httpToStandIn({ apiUrl, ca, port, host }: StandInAddress): ImportHttp {
  return {
    apiUrl,
    fileHosts: [host],
    localTest: {
      ca,
      lookup: (_host, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]),
      port,
      hosts: [host],
    },
  };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const bare = address.replace(/^::ffff:/i, '');
  return /^127(\.\d{1,3}){3}$/.test(bare) || address === '::1';
}

type Principal = { userId: string; teamIds: string[] | null };

export async function startFakeLinear(
  world: LinearWorld,
  faults: Faults = {},
  options: {
    host?: string;
    /** Serves the files host over TLS with this throw-away certificate, as the real one is (downloads need it). */
    filesTls?: { key: string; cert: string };
    /**
     * The name the files carry in the answers, in place of this machine's address and port (with `filesTls` only): the
     * real source has one constant host, and a test that follows files through the whole import wants the same.
     */
    filesHost?: string;
    /** The world is never changed while the stand-in runs: it may keep what it computes. For generated worlds. */
    still?: boolean;
  } = {},
): Promise<FakeLinear> {
  const index: Index | undefined = options.still
    ? { byId: new Map(), lists: new Map() }
    : undefined;
  const host = options.host ?? '127.0.0.1';
  if (!isLoopbackAddress(host)) {
    throw new Error(`the stand-in listens on the loopback address only, not on "${host}"`);
  }
  const principals = new Map<string, Principal>();
  const mint = (user: string, opts: { teamIds?: string[] } = {}): string => {
    const key = `fake_${randomBytes(20).toString('hex')}`;
    principals.set(key, { userId: `usr-${user}`, teamIds: opts.teamIds ?? null });
    return key;
  };
  const owner = mint('ada');
  const outsider = mint('ben');

  const requests: RecordedRequest[] = [];
  const fileRequests: RecordedRequest[] = [];
  const clock = () => (faults.now ?? Date.now)();
  let used = 0;
  let points = 0;

  // ---- the files host
  const serveFiles = (req: IncomingMessage, res: ServerResponse) => {
    void serveFile(req, res).catch(() => res.destroy());
  };
  const files = options.filesTls
    ? createTlsServer(options.filesTls, serveFiles)
    : createServer(serveFiles);
  const filePort = await listen(files, host);
  const fileBase =
    options.filesTls && options.filesHost
      ? `https://${options.filesHost}/`
      : `${options.filesTls ? 'https' : 'http'}://127.0.0.1:${filePort}/`;

  async function serveFile(req: IncomingMessage, res: ServerResponse): Promise<void> {
    record(fileRequests, req, '');
    if (!isLoopbackAddress(req.socket.remoteAddress)) return void req.socket.destroy();
    const key = req.headers.authorization;
    if (!key || !principals.has(key)) {
      res.writeHead(401).end();
      return;
    }
    const name = decodeURIComponent((req.url ?? '/').slice(1));
    const file = world.files.find((f) => f.name === name);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    await sendFile(res, file);
  }

  // ---- the API
  const api = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });
  const apiPort = await listen(api, host);
  const url = `http://127.0.0.1:${apiPort}/graphql`;

  function record(into: RecordedRequest[], req: IncomingMessage, body: string): RecordedRequest {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = String(value);
    const entry: RecordedRequest = {
      n: into.length + 1,
      method: req.method ?? '',
      path: req.url ?? '',
      headers,
      body,
      operation: 'unknown',
      variables: {},
      remoteAddress: req.socket.remoteAddress,
    };
    into.push(entry);
    return entry;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const entry = record(requests, req, body);
    // Read what the request says before a fault can answer it, so the test sees it even then.
    try {
      const sent = JSON.parse(body) as { variables?: Record<string, unknown> };
      entry.variables = sent.variables ?? {};
    } catch {
      // not JSON: the request stays empty
    }
    const done = () => {
      entry.status = res.statusCode;
      faults.afterAnswer?.(entry);
    };
    res.on('finish', done);
    if (!isLoopbackAddress(req.socket.remoteAddress)) return void req.socket.destroy();

    const fault = faults.intercept?.(entry);
    let partial = false;
    let quota: Extract<Fault, { quota: unknown }>['quota'] | undefined;
    if (fault) {
      if ('status' in fault)
        return void res.writeHead(fault.status, fault.headers).end(fault.body ?? '');
      if ('rateLimited' in fault) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (fault.rateLimited.retryAfter !== undefined)
          headers['retry-after'] = String(fault.rateLimited.retryAfter);
        return void res.writeHead(429, headers).end(
          JSON.stringify({
            errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }],
          }),
        );
      }
      if ('redirect' in fault) return void res.writeHead(307, { location: fault.redirect }).end();
      if ('delayMs' in fault) await new Promise((r) => setTimeout(r, fault.delayMs));
      if ('slowBody' in fault) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(fault.slowBody.chunks * 2),
        });
        for (let i = 0; i < fault.slowBody.chunks; i++) {
          if (res.destroyed) return;
          res.write('  ');
          await new Promise((r) => setTimeout(r, fault.slowBody.gapMs));
        }
        return void res.end();
      }
      if ('destroy' in fault) return void req.socket.destroy();
      if ('echo' in fault) {
        const message = `refused: key ${req.headers.authorization ?? ''} ${fault.echo.text ?? ''} ${body}`;
        return void res
          .writeHead(fault.echo.status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ errors: [{ message, extensions: { code: 'ECHO' } }] }));
      }
      if ('partial' in fault) partial = true;
      if ('quota' in fault) quota = fault.quota;
      if ('tooBig' in fault) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data":{"pad":"');
        const chunk = 'x'.repeat(64 * 1024);
        for (let sent = 0; sent < fault.tooBig; sent += chunk.length) {
          if (res.destroyed) return;
          if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
        }
        return void res.end('"}}');
      }
      if ('badJson' in fault)
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('not json {');
    }

    const answer = (status: number, json: unknown, extra: Record<string, string> = {}) => {
      const text = JSON.stringify(json);
      res.writeHead(status, { 'content-type': 'application/json', ...extra }).end(text);
    };
    const fail = (status: number, code: string, message: string) =>
      answer(status, { errors: [{ message, extensions: { code } }] }, limitHeaders(0, quota));

    if (req.method !== 'POST' || !req.url?.startsWith('/graphql'))
      return void res.writeHead(404).end();
    const principal = principals.get(req.headers.authorization ?? '');
    if (!principal) return fail(401, 'AUTHENTICATION_ERROR', 'Authentication required');

    let request: { query?: unknown; variables?: unknown };
    try {
      request = JSON.parse(body) as typeof request;
    } catch {
      return fail(400, 'BAD_REQUEST', 'The body is not JSON');
    }
    const variables = (request.variables ?? {}) as Record<string, unknown>;
    entry.variables = variables;
    if (typeof request.query !== 'string') return fail(400, 'BAD_REQUEST', 'No query');
    let document: ReturnType<typeof parse>;
    try {
      document = parse(request.query);
    } catch (error) {
      return fail(400, 'GRAPHQL_PARSE_FAILED', (error as Error).message);
    }
    const operation = getOperationAST(document, null);
    entry.operation = operation?.operation ?? 'unknown';
    if (operation?.operation !== 'query') {
      return fail(400, 'BAD_REQUEST', 'Only queries are accepted by this server');
    }
    const problems = validate(schema, document);
    if (problems.length > 0)
      return fail(400, 'GRAPHQL_VALIDATION_FAILED', problems.map((p) => p.message).join('; '));

    const cost = estimateComplexity(schema, document, variables);
    if (cost > MAX_POINTS_PER_QUERY) {
      return fail(
        400,
        'QUERY_TOO_COMPLEX',
        `Query complexity ${cost} is above ${MAX_POINTS_PER_QUERY}`,
      );
    }
    used += 1;
    points += cost;

    const result = await execute({
      schema,
      document,
      variableValues: variables,
      rootValue: {},
      contextValue: { world, principal, faults, fileBase, index } satisfies Context,
      fieldResolver: resolveField,
    });
    const data = result.data ? substituteFiles(result.data, fileBase) : result.data;
    const errors = result.errors?.map((e) => ({
      message: e.message,
      extensions: { code: 'INVALID_INPUT' },
    }));
    const json: Record<string, unknown> = { data: data ?? null };
    if (errors?.length) json.errors = errors;
    if (partial)
      json.errors = [
        { message: 'One of the fields could not be read', extensions: { code: 'PARTIAL' } },
      ];
    answer(200, json, limitHeaders(cost, quota));
  }

  function limitHeaders(
    cost: number,
    quota?: Extract<Fault, { quota: unknown }>['quota'],
  ): Record<string, string> {
    const reset = clock() + (quota?.resetInMs ?? HOUR_MS);
    return {
      'x-ratelimit-requests-limit': String(REQUESTS_PER_HOUR),
      'x-ratelimit-requests-remaining': String(
        quota?.requestsRemaining ?? Math.max(0, REQUESTS_PER_HOUR - used),
      ),
      'x-ratelimit-requests-reset': String(reset),
      'x-complexity': String(cost),
      'x-ratelimit-complexity-limit': String(POINTS_PER_HOUR),
      'x-ratelimit-complexity-remaining': String(
        quota?.complexityRemaining ?? Math.max(0, POINTS_PER_HOUR - points),
      ),
      'x-ratelimit-complexity-reset': String(reset),
    };
  }

  return {
    http:
      options.filesTls && options.filesHost
        ? httpToStandIn({
            apiUrl: url,
            ca: options.filesTls.cert,
            port: filePort,
            host: options.filesHost,
          })
        : { apiUrl: url, fileHosts: [`127.0.0.1:${filePort}`], localTest: {} },
    url,
    requests,
    fileRequests,
    world,
    faults,
    keys: { owner, outsider, for: mint },
    fileUrl: (name) => `${fileBase}${encodeURIComponent(name)}`,
    filesPort: filePort,
    async stop() {
      for (const server of [api, files]) {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    },
  };
}

// ---------------------------------------------------------------- plumbing

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((ready, fail) => {
    server.once('error', fail);
    server.listen(0, host, ready);
  });
  const address = server.address() as AddressInfo;
  if (!isLoopbackAddress(address.address)) {
    server.close();
    throw new Error(
      `the stand-in listens on the loopback address only, not on "${address.address}"`,
    );
  }
  return address.port;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function sendFile(res: ServerResponse, file: WorldFile): Promise<void> {
  const status = file.status ?? 200;
  const body = file.body;
  if (body === null) return void res.writeHead(status, { 'content-type': file.contentType }).end();
  if ('zeros' in body) {
    res.writeHead(status, {
      'content-type': file.contentType,
      'content-length': String(body.zeros),
    });
    const chunk = Buffer.alloc(1024 * 1024);
    for (let sent = 0; sent < body.zeros; sent += chunk.length) {
      if (res.destroyed) return;
      const piece = chunk.subarray(0, Math.min(chunk.length, body.zeros - sent));
      if (!res.write(piece)) await new Promise((r) => res.once('drain', r));
    }
    return void res.end();
  }
  res
    .writeHead(status, {
      'content-type': file.contentType,
      'content-length': String(body.byteLength),
    })
    .end(body);
}

/** Texts in the world name files as `FILES://name`; the answer gives the address on the files host. */
function substituteFiles<T>(value: T, base: string): T {
  if (typeof value === 'string') return value.replaceAll(FILES_SCHEME, base) as T;
  if (Array.isArray(value)) return value.map((v) => substituteFiles(v, base)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substituteFiles(v, base)]),
    ) as T;
  }
  return value;
}

// ---------------------------------------------------------------- what the world looks like to a key

type Context = {
  world: LinearWorld;
  principal: Principal;
  faults: Faults;
  fileBase: string;
  index?: Index;
};
/**
 * What a world that never changes lets the stand-in keep: every object by its id, and every list a query asked for,
 * filtered and in order. A generated world of 100,000 comments is read page by page in minutes instead of days.
 */
type Index = { byId: Map<string, Map<unknown, Rec>>; lists: Map<string, Rec[]> };
type Args = Record<string, unknown>;

const COLLECTION: Record<string, keyof LinearWorld> = {
  User: 'users',
  Team: 'teams',
  TeamMembership: 'memberships',
  WorkflowState: 'states',
  IssueLabel: 'labels',
  Cycle: 'cycles',
  Project: 'projects',
  ProjectMilestone: 'milestones',
  ProjectUpdate: 'projectUpdates',
  Initiative: 'initiatives',
  InitiativeUpdate: 'initiativeUpdates',
  InitiativeToProject: 'initiativeProjects',
  Document: 'documents',
  Issue: 'issues',
  IssueRelation: 'relations',
  Comment: 'comments',
  Attachment: 'attachments',
  CustomView: 'views',
  Template: 'templates',
};

/** The type a relation field points at, by the name of the field; `parent` and `inheritedFrom` point at the same type. */
const RELATION: Record<string, string> = {
  team: 'Team',
  state: 'WorkflowState',
  assignee: 'User',
  creator: 'User',
  delegate: 'User',
  user: 'User',
  lead: 'User',
  owner: 'User',
  personalUser: 'User',
  updatedBy: 'User',
  resolvingUser: 'User',
  project: 'Project',
  projectMilestone: 'ProjectMilestone',
  cycle: 'Cycle',
  initiative: 'Initiative',
  initiativeUpdate: 'InitiativeUpdate',
  projectUpdate: 'ProjectUpdate',
  issue: 'Issue',
  relatedIssue: 'Issue',
  leadTeam: 'Team',
  parentInitiative: 'Initiative',
  parentDocument: 'Document',
  document: 'Document',
  resolvingComment: 'Comment',
};

const rowsOf = (world: LinearWorld, type: string): Rec[] => {
  const collection = COLLECTION[type];
  return collection ? (world[collection] as Rec[]) : [];
};

function rowById(ctx: Context, type: string, id: unknown): Rec | undefined {
  if (!ctx.index) return rowsOf(ctx.world, type).find((r) => r.id === id);
  let rows = ctx.index.byId.get(type);
  if (!rows) {
    rows = new Map(rowsOf(ctx.world, type).map((r) => [r.id, r]));
    ctx.index.byId.set(type, rows);
  }
  return rows.get(id);
}

function teamVisible(ctx: Context, teamId: unknown): boolean {
  if (typeof teamId !== 'string') return false;
  const { world, principal } = ctx;
  if (principal.teamIds && !principal.teamIds.includes(teamId)) return false;
  const team = world.teams.find((t) => t.id === teamId);
  if (!team) return false;
  const member = (id: string) =>
    world.memberships.some((m) => m.teamId === id && m.userId === principal.userId);
  if (team.visibility === 'public') return true;
  if (member(team.id)) return true;
  // A restricted team can be seen by the members of its parent.
  return (
    team.visibility === 'restricted' && typeof team.parentId === 'string' && member(team.parentId)
  );
}

function visible(ctx: Context, type: string, row: Rec): boolean {
  const { principal } = ctx;
  const byId = (t: string, id: unknown) => rowById(ctx, t, id);
  const issueVisible = (id: unknown) => {
    const issue = byId('Issue', id);
    return !!issue && teamVisible(ctx, issue.teamId);
  };
  const projectVisible = (id: unknown) => {
    const project = byId('Project', id);
    return !!project && (project.teamIds as string[]).some((t) => teamVisible(ctx, t));
  };
  const initiativeVisible = (id: unknown) => {
    const initiative = byId('Initiative', id);
    return (
      !!initiative &&
      (initiative.visibility === 'public' || teamVisible(ctx, initiative.leadTeamId))
    );
  };
  const documentVisible = (id: unknown): boolean => {
    const doc = byId('Document', id);
    return !!doc && visible(ctx, 'Document', doc);
  };
  switch (type) {
    case 'User':
      return true;
    case 'Team':
      return teamVisible(ctx, row.id);
    case 'TeamMembership':
    case 'WorkflowState':
    case 'Cycle':
    case 'Issue':
      return teamVisible(ctx, row.teamId);
    case 'IssueLabel':
      return row.teamId == null || teamVisible(ctx, row.teamId);
    case 'Template':
      return row.teamId == null || teamVisible(ctx, row.teamId);
    case 'CustomView':
      if (row.shared === false) return row.ownerId === principal.userId;
      return row.teamId == null || teamVisible(ctx, row.teamId);
    case 'Project':
      return projectVisible(row.id);
    case 'ProjectMilestone':
    case 'ProjectUpdate':
      return projectVisible(row.projectId);
    case 'Initiative':
      return initiativeVisible(row.id);
    case 'InitiativeUpdate':
      return initiativeVisible(row.initiativeId);
    case 'InitiativeToProject':
      return initiativeVisible(row.initiativeId) && projectVisible(row.projectId);
    case 'IssueRelation':
      return issueVisible(row.issueId) && issueVisible(row.relatedIssueId);
    case 'Attachment':
      return issueVisible(row.issueId);
    case 'Document':
      if (row.personalUserId) return row.personalUserId === principal.userId;
      if (row.teamId) return teamVisible(ctx, row.teamId);
      if (row.projectId) return projectVisible(row.projectId);
      if (row.initiativeId) return initiativeVisible(row.initiativeId);
      if (row.issueId) return issueVisible(row.issueId);
      return true;
    case 'Comment': {
      const content = row.documentContent as { issueId?: string; documentId?: string } | undefined;
      if (row.issueId) return issueVisible(row.issueId);
      if (row.projectId) return projectVisible(row.projectId);
      if (row.projectUpdateId)
        return projectVisible(byId('ProjectUpdate', row.projectUpdateId)?.projectId);
      if (row.initiativeId) return initiativeVisible(row.initiativeId);
      if (row.initiativeUpdateId)
        return initiativeVisible(byId('InitiativeUpdate', row.initiativeUpdateId)?.initiativeId);
      if (content?.issueId) return issueVisible(content.issueId);
      if (content?.documentId) return documentVisible(content.documentId);
      return false;
    }
    default:
      return true;
  }
}

function lookup(ctx: Context, type: string, id: unknown): Rec | null {
  if (id == null) return null;
  const row = rowById(ctx, type, id);
  return row && visible(ctx, type, row) ? row : null;
}

// ---------------------------------------------------------------- filters

function compare(value: unknown, filter: Record<string, unknown>): boolean {
  for (const [op, wanted] of Object.entries(filter)) {
    if (op === 'eq' && value !== wanted) return false;
    if (op === 'neq' && value === wanted) return false;
    if (op === 'in' && !(wanted as unknown[]).includes(value)) return false;
    if (op === 'nin' && (wanted as unknown[]).includes(value)) return false;
  }
  return true;
}

/** The object a relation filter looks into, and the type of that object. */
function related(
  ctx: Context,
  type: string,
  row: Rec,
  key: string,
): { type: string; value: Rec | Rec[] | null } {
  if (key === 'accessibleTeams') {
    const ids = (row.teamIds as string[]).filter((t) => teamVisible(ctx, t));
    return {
      type: 'Team',
      value: ids.map((id) => lookup(ctx, 'Team', id)).filter((r): r is Rec => !!r),
    };
  }
  if (key === 'documentContent') return { type: 'DocumentContent', value: documentContentOf(row) };
  if (type === 'DocumentContent') {
    const target = RELATION[key];
    return { type: target ?? '', value: target ? lookup(ctx, target, row[`${key}Id`]) : null };
  }
  const target = key === 'parent' || key === 'inheritedFrom' ? type : RELATION[key];
  if (!target) throw new Error(`no relation ${key} on ${type}`);
  return { type: target, value: lookup(ctx, target, row[`${key}Id`]) };
}

function evalFilter(
  ctx: Context,
  type: string,
  subject: Rec | null,
  filter: Record<string, unknown>,
): boolean {
  if ('null' in filter) {
    if (subject === null) return filter.null === true;
    if (filter.null === true) return false;
  } else if (subject === null) return false;
  for (const [key, wanted] of Object.entries(filter)) {
    if (key === 'null') continue;
    if (key === 'and') {
      if (!(wanted as Record<string, unknown>[]).every((f) => evalFilter(ctx, type, subject, f)))
        return false;
    } else if (key === 'or') {
      if (!(wanted as Record<string, unknown>[]).some((f) => evalFilter(ctx, type, subject, f)))
        return false;
    } else if (key === 'id') {
      if (!compare(subject?.id, wanted as Record<string, unknown>)) return false;
    } else {
      if (!subject) return false;
      const { type: targetType, value } = related(ctx, type, subject, key);
      const sub = wanted as Record<string, unknown>;
      if (Array.isArray(value)) {
        const ok =
          ('some' in sub
            ? value.some((v) => evalFilter(ctx, targetType, v, sub.some as Record<string, unknown>))
            : true) &&
          ('every' in sub
            ? value.every((v) =>
                evalFilter(ctx, targetType, v, sub.every as Record<string, unknown>),
              )
            : true);
        if (!ok) return false;
      } else if (!evalFilter(ctx, targetType, value, sub)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------- paging

const cursorOf = (row: Rec): string =>
  Buffer.from(`${String(row.createdAt)}|${row.id}`).toString('base64url');
const keyOf = (row: Rec): string => `${String(row.createdAt)}|${row.id}`;

const inOrder = (rows: Rec[]): Rec[] =>
  [...rows].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));

function connection(ctx: Context, rows: Rec[], args: Args, sorted = inOrder(rows)): unknown {
  const first = typeof args.first === 'number' ? args.first : DEFAULT_PAGE;
  if (first < 1 || first > MAX_PAGE)
    throw new GraphQLError(`Argument first must be between 1 and ${MAX_PAGE}`);
  let start = 0;
  if (typeof args.after === 'string') {
    const expire = ctx.faults.expireCursors;
    if (expire) {
      if (typeof expire === 'number') ctx.faults.expireCursors = expire - 1;
      throw new GraphQLError('Invalid cursor: it is not known any more');
    }
    const after = Buffer.from(args.after, 'base64url').toString('utf8');
    start = sorted.findIndex((row) => keyOf(row) > after);
    if (start < 0) start = sorted.length;
  }
  const nodes = sorted.slice(start, start + first);
  const overlap = Math.min(ctx.faults.overlap ?? 0, Math.max(0, nodes.length - 1));
  const last = nodes[nodes.length - 1 - overlap];
  return {
    nodes,
    pageInfo: {
      hasNextPage: start + first < sorted.length,
      hasPreviousPage: start > 0,
      startCursor: nodes[0] ? cursorOf(nodes[0]) : null,
      endCursor: last ? cursorOf(last) : null,
    },
  };
}

/** A connection over a list that is not a table (subscribers, state spans, links): the cursor is the index. */
function listConnection(items: Rec[], args: Args): unknown {
  const first = typeof args.first === 'number' ? args.first : undefined;
  const lastN = typeof args.last === 'number' ? args.last : undefined;
  if (lastN !== undefined && first === undefined) {
    const nodes = items.slice(Math.max(0, items.length - lastN));
    return {
      nodes,
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: items.length > lastN,
        startCursor: null,
        endCursor: null,
      },
    };
  }
  const size = first ?? DEFAULT_PAGE;
  if (size < 1 || size > MAX_PAGE)
    throw new GraphQLError(`Argument first must be between 1 and ${MAX_PAGE}`);
  const start =
    typeof args.after === 'string'
      ? Number(Buffer.from(args.after, 'base64url').toString('utf8')) + 1
      : 0;
  const nodes = items.slice(start, start + size);
  return {
    nodes,
    pageInfo: {
      hasNextPage: start + size < items.length,
      hasPreviousPage: start > 0,
      startCursor: null,
      endCursor: nodes.length
        ? Buffer.from(String(start + nodes.length - 1)).toString('base64url')
        : null,
    },
  };
}

// ---------------------------------------------------------------- resolvers

function documentContentOf(row: Rec): Rec | null {
  const content = row.documentContent as { issueId?: string; documentId?: string } | undefined;
  if (!content) return null;
  return { id: `dc-${content.issueId ?? content.documentId}`, ...content };
}

const ROOT_CONNECTIONS: Record<string, string> = {
  users: 'User',
  teams: 'Team',
  teamMemberships: 'TeamMembership',
  workflowStates: 'WorkflowState',
  issueLabels: 'IssueLabel',
  cycles: 'Cycle',
  projects: 'Project',
  projectMilestones: 'ProjectMilestone',
  projectUpdates: 'ProjectUpdate',
  initiatives: 'Initiative',
  initiativeUpdates: 'InitiativeUpdate',
  initiativeToProjects: 'InitiativeToProject',
  documents: 'Document',
  issues: 'Issue',
  issueRelations: 'IssueRelation',
  comments: 'Comment',
  attachments: 'Attachment',
  customViews: 'CustomView',
};

function listRoot(ctx: Context, type: string, args: Args): unknown {
  const asked = JSON.stringify([
    type,
    ctx.principal,
    args.includeArchived,
    args.includeDisabled,
    args.filter,
  ]);
  const kept = ctx.index?.lists.get(asked);
  if (kept) return connection(ctx, kept, args, kept);
  let rows = rowsOf(ctx.world, type).filter((row) => visible(ctx, type, row));
  if (args.includeArchived !== true) rows = rows.filter((row) => !row.archivedAt);
  if (type === 'User' && args.includeDisabled !== true)
    rows = rows.filter((row) => row.active !== false);
  const filter = args.filter as Record<string, unknown> | undefined;
  if (filter) rows = rows.filter((row) => evalFilter(ctx, type, row, filter));
  const sorted = inOrder(rows);
  ctx.index?.lists.set(asked, sorted);
  return connection(ctx, sorted, args, sorted);
}

const resolveField: GraphQLFieldResolver<Rec, Context, Args> = (source, args, ctx, info) => {
  const type = info.parentType.name;
  const field = info.fieldName;
  const { world, principal } = ctx;

  if (type === 'Query') {
    if (field in ROOT_CONNECTIONS) return listRoot(ctx, ROOT_CONNECTIONS[field] as string, args);
    switch (field) {
      case 'viewer':
        return lookup(ctx, 'User', principal.userId);
      case 'organization':
        return world.organization;
      case 'templates':
        return world.templates.filter((row) => visible(ctx, 'Template', row));
      case 'issue':
        return lookup(ctx, 'Issue', args.id);
      case 'team':
        return lookup(ctx, 'Team', args.id);
      default:
        throw new GraphQLError(`${field} is not served by the stand-in`);
    }
  }

  switch (`${type}.${field}`) {
    case 'Organization.userCount':
      return world.users.filter((u) => u.active !== false && u.app !== true).length;
    case 'Organization.createdIssueCount':
      return world.issues.length;
    case 'Team.issueCount':
      return world.issues.filter(
        (i) =>
          i.teamId === source.id &&
          i.trashed !== true &&
          (args.includeArchived === true || !i.archivedAt),
      ).length;
    case 'Team.members': {
      const ids = world.memberships.filter((m) => m.teamId === source.id).map((m) => m.userId);
      return connection(
        ctx,
        world.users.filter((u) => ids.includes(u.id) && u.active !== false),
        args,
      );
    }
    case 'Issue.subscribers': {
      const ids = (source.subscriberIds as string[]) ?? [];
      const users = ids.map(
        (id) =>
          world.users.find((u) => u.id === id) ?? ({ id, name: 'Unknown', createdAt: '' } as Rec),
      );
      return listConnection(users, args);
    }
    case 'Issue.stateHistory':
      return listConnection(source.stateHistory as Rec[], args);
    case 'Project.teams':
      return listConnection(
        (source.teamIds as string[])
          .map((id) => lookup(ctx, 'Team', id))
          .filter((r): r is Rec => !!r),
        args,
      );
    case 'Project.members':
      return listConnection(
        (source.memberIds as string[])
          .map((id) => lookup(ctx, 'User', id))
          .filter((r): r is Rec => !!r),
        args,
      );
    case 'Project.externalLinks':
    case 'Initiative.links':
      return listConnection((source.externalLinks ?? source.links) as Rec[], args);
    case 'Comment.documentContent':
      return documentContentOf(source);
    default:
      break;
  }

  // A relation stored as an id.
  const idKey = `${field}Id`;
  if (idKey in source) {
    const target = field === 'parent' || field === 'inheritedFrom' ? type : RELATION[field];
    if (target) return lookup(ctx, target, source[idKey]);
  }
  return (source as Record<string, unknown>)[field];
};
