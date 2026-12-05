// Every route of /api/v1 as test data: who may call it and what each kind of caller gets. The permission tests loop
// over this table; `coverage.test.ts` fails when the app registers a v1 route with no row here, or a row has no route.
// A route added to /api/v1 without a row is a route nobody asked "who may call this?" about.
//
// Callers (each a real token, cookie or header, made fresh by the tests):
//   listedTeam          a token of an account listed in team A of workspace 1
//   unlistedTeam        a token of an account listed in team B only (same workspace)
//   otherWorkspace      a token of an account of workspace 2, calling workspace 1's routes and ids
//   revoked             a token that was revoked
//   deactivatedAccount  a token of an account that was deactivated
//   noToken             no Authorization header
//   cookieOnly          a valid session cookie of a person, no Authorization header
//   garbage             `Authorization: Bearer` with something that is not a token
export const V1_CALLER_KINDS = [
  'listedTeam',
  'unlistedTeam',
  'otherWorkspace',
  'revoked',
  'deactivatedAccount',
  'noToken',
  'cookieOnly',
  'garbage',
] as const;
export type V1CallerKind = (typeof V1_CALLER_KINDS)[number];

/** The kinds that are not a live token: every v1 route answers them 401, whatever the route is. */
export const V1_UNAUTHENTICATED: readonly V1CallerKind[] = [
  'revoked',
  'deactivatedAccount',
  'noToken',
  'cookieOnly',
  'garbage',
];

/** The ids of the fixture workspace a row may name (the same ones for every kind of caller). */
export type V1Ids = {
  engTeamId: string;
  opsTeamId: string;
  /** An issue of the public ENG team, made by a person. */
  engIssueId: string;
  /** An issue of the private OPS team. */
  opsIssueId: string;
};

/** What a row sends: the concrete path (with its query), a body, and headers such as the Idempotency-Key. */
export type V1Request = { path: string; body?: unknown; headers?: Record<string, string> };

export type V1Case = {
  /** Unique. */
  name: string;
  method: string;
  /** The path as the app registers it (`/api/v1/me`, `/api/v1/issues/:issue`): what `coverage.test.ts` compares. */
  path: string;
  /** The request to send, from the ids of the fixture; without it the row sends `path` with no body. */
  request?: (ids: V1Ids) => V1Request;
  /** The status each kind of caller gets. */
  expect: Record<V1CallerKind, number>;
};

/** Every kind that is not a live token answers 401 whatever the row is; the rows say what the three live ones get. */
const live = (
  listedTeam: number,
  unlistedTeam: number,
  otherWorkspace: number,
): Record<V1CallerKind, number> => ({
  listedTeam,
  unlistedTeam,
  otherWorkspace,
  revoked: 401,
  deactivatedAccount: 401,
  noToken: 401,
  cookieOnly: 401,
  garbage: 401,
});

const withKey = (): Record<string, string> => ({ 'Idempotency-Key': crypto.randomUUID() });

const authenticatedOnly = (live: number): Record<V1CallerKind, number> => ({
  listedTeam: live,
  unlistedTeam: live,
  otherWorkspace: live,
  revoked: 401,
  deactivatedAccount: 401,
  noToken: 401,
  cookieOnly: 401,
  garbage: 401,
});

// `listedTeam` lists ENG, `unlistedTeam` lists OPS only, `otherWorkspace` is an account of a second workspace that
// names the ids of the first one.
export const V1_ENDPOINTS: V1Case[] = [
  // Who the token is: any live token answers for itself, in its own workspace.
  { name: 'me', method: 'GET', path: '/api/v1/me', expect: authenticatedOnly(200) },

  // Reference data: only what the token's own teams hold.
  { name: 'teams: list', method: 'GET', path: '/api/v1/teams', expect: authenticatedOnly(200) },
  {
    name: 'workflow states of ENG',
    method: 'GET',
    path: '/api/v1/teams/:teamId/workflow-states',
    request: (ids) => ({ path: `/api/v1/teams/${ids.engTeamId}/workflow-states` }),
    expect: live(200, 404, 404),
  },
  {
    name: 'workflow states of the private OPS team',
    method: 'GET',
    path: '/api/v1/teams/:teamId/workflow-states',
    request: (ids) => ({ path: `/api/v1/teams/${ids.opsTeamId}/workflow-states` }),
    expect: live(404, 200, 404),
  },
  { name: 'labels: list', method: 'GET', path: '/api/v1/labels', expect: authenticatedOnly(200) },
  {
    name: 'labels of ENG',
    method: 'GET',
    path: '/api/v1/labels',
    request: (ids) => ({ path: `/api/v1/labels?teamId=${ids.engTeamId}` }),
    expect: live(200, 404, 404),
  },
  {
    // An address nobody has: every live token gets the same empty list, whoever it is.
    name: 'members: by email',
    method: 'GET',
    path: '/api/v1/members',
    request: () => ({ path: '/api/v1/members?email=nobody%40example.test' }),
    expect: authenticatedOnly(200),
  },

  // The feed: a token reads the events of its own teams and nothing else.
  { name: 'events: feed', method: 'GET', path: '/api/v1/events', expect: authenticatedOnly(200) },
  {
    name: 'events: feed of ENG',
    method: 'GET',
    path: '/api/v1/events',
    request: (ids) => ({ path: `/api/v1/events?teamId=${ids.engTeamId}` }),
    expect: live(200, 404, 404),
  },
  {
    name: 'events: feed of the private OPS team',
    method: 'GET',
    path: '/api/v1/events',
    request: (ids) => ({ path: `/api/v1/events?teamId=${ids.opsTeamId}` }),
    expect: live(404, 200, 404),
  },

  // Issues. Whatever a token cannot see is 404, the same as what does not exist.
  {
    name: 'issues: create in ENG',
    method: 'POST',
    path: '/api/v1/issues',
    request: (ids) => ({
      path: '/api/v1/issues',
      body: { teamId: ids.engTeamId, title: 'Made by the table' },
      headers: withKey(),
    }),
    expect: live(201, 404, 404),
  },
  {
    name: 'issues: create in OPS',
    method: 'POST',
    path: '/api/v1/issues',
    request: (ids) => ({
      path: '/api/v1/issues',
      body: { teamId: ids.opsTeamId, title: 'Made by the table' },
      headers: withKey(),
    }),
    expect: live(404, 201, 404),
  },
  {
    name: 'issues: list',
    method: 'GET',
    path: '/api/v1/issues',
    expect: authenticatedOnly(200),
  },
  {
    name: 'issues: list one team',
    method: 'GET',
    path: '/api/v1/issues',
    request: (ids) => ({ path: `/api/v1/issues?teamId=${ids.engTeamId}` }),
    expect: live(200, 404, 404),
  },
  {
    name: 'issues: read one of ENG',
    method: 'GET',
    path: '/api/v1/issues/:issue',
    request: (ids) => ({ path: `/api/v1/issues/${ids.engIssueId}` }),
    expect: live(200, 404, 404),
  },
  {
    name: 'issues: read one of the private OPS team',
    method: 'GET',
    path: '/api/v1/issues/:issue',
    request: (ids) => ({ path: `/api/v1/issues/${ids.opsIssueId}` }),
    expect: live(404, 200, 404),
  },
  {
    // Visible, but made by a person: a guest edits only what its own account made.
    name: 'issues: update an issue a person made',
    method: 'PATCH',
    path: '/api/v1/issues/:issue',
    request: (ids) => ({
      path: `/api/v1/issues/${ids.engIssueId}`,
      body: { title: 'Changed by the table' },
      headers: withKey(),
    }),
    expect: live(403, 404, 404),
  },
];

/** `METHOD /path`, the form `listRoutes` entries are compared in. */
export const v1PatternOf = (c: V1Case): string => `${c.method} ${c.path}`;
