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

export type V1Case = {
  /** Unique. */
  name: string;
  method: string;
  /** The path as the app registers it (`/api/v1/me`, later `/api/v1/issues/:issueId`). */
  path: string;
  body?: unknown;
  /** The status each kind of caller gets. */
  expect: Record<V1CallerKind, number>;
};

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

export const V1_ENDPOINTS: V1Case[] = [
  // Who the token is: any live token answers for itself, in its own workspace.
  { name: 'me', method: 'GET', path: '/api/v1/me', expect: authenticatedOnly(200) },
];

/** `METHOD /path`, the form `listRoutes` entries are compared in. */
export const v1PatternOf = (c: V1Case): string => `${c.method} ${c.path}`;
