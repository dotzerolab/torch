// The auth exit gate for service tokens. A token is a credential for /api/v1 and for nothing else: the cookie API
// ignores `Authorization`, and /api/v1 ignores cookies. This file holds the fence between the two; the rest of the
// permission tests for service accounts is added beside it.
// The auth exit gate for service tokens. A token is a credential for /api/v1 and for nothing else: the cookie API
// ignores `Authorization`, and /api/v1 ignores cookies. This file holds the fence between the two, the table of
// callers for every v1 route, what a token can reach, and one test per place where a service account could have
// slipped into a rule that was written for people (sign-in, sessions, invites, assignees, subscribers, mentions, the
// member list, role and activation changes, team membership). Each answers cleanly, never with a 500 from the
// database's own checks.
import {
  auditLog,
  invite,
  issueActivity,
  issueSubscriber,
  loginToken,
  member,
  session,
  team,
  teamMember,
} from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import { consumeMagicLink, issueMagicLink, previewMagicLink } from '../auth/magic-link.ts';
import { createSessionsForMembers } from '../auth/sessions.ts';
import { generateToken, hashToken } from '../auth/tokens.ts';
import type { Db } from '../db.ts';
import { acceptInvite, createInvite } from '../invites/service.ts';
import { createIssue } from '../issues/create-issue.ts';
import { listIssues } from '../issues/list.ts';
import { addSubscriber } from '../issues/subscribers.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { changeMemberRole, listMembers, setMemberActive } from '../members/service.ts';
import { listMentionCandidates } from '../mentions/service.ts';
import {
  createServiceToken,
  deactivateServiceAccount,
  setServiceAccountTeams,
} from '../service-accounts/service.ts';
import { addTeamMember, removeTeamMember } from '../teams/service.ts';
import { actorOf, openSession, refusal, successOf } from '../test/admin-helpers.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { createRouteProbeApp, createWorld, ENDPOINTS, type World } from '../test/endpoints.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf as personActorOf } from '../test/issue-helpers.ts';
import { makeConnection, makePersonalToken } from '../test/member-tokens.ts';
import { makeServiceToken, makeServiceTokenIn } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { createV1Callers } from '../test/v1-callers.ts';
import { createServiceTokenAuth } from './auth.ts';
import { V1_ENDPOINTS, V1_UNAUTHENTICATED, type V1CallerKind } from './endpoints.ts';
import { V1_EVENT_TYPES } from './feed.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[v1/permissions.test] SKIPPED the service token permission tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe('the bearer fence is structural', () => {
  it('no /api/v1 route path contains "handoff" (P2 puts its session-only routes in ENDPOINTS, where the loop below fences them)', () => {
    const v1 = listRoutes(createRouteProbeApp()).filter((route) =>
      route.path.startsWith('/api/v1'),
    );

    expect(v1.length).toBeGreaterThan(0);
    for (const route of v1) expect(route.path.toLowerCase(), route.path).not.toContain('handoff');
  });
});

describe('the feed whitelist is structural', () => {
  it('no integrator event type belongs to a handoff (handoff events carry no team and are never whitelisted)', () => {
    for (const type of V1_EVENT_TYPES) expect(type.toLowerCase(), type).not.toContain('handoff');
  });
});

describe.skipIf(!databaseUrl)('a service token is not a session', () => {
  const getDb = useSharedDatabase();
  let world: World;
  let secret: string;
  const memberSecrets = { personal: '', access: '' };
  beforeAll(async () => {
    const db = getDb();
    world = await createWorld(db);
    const { a } = world;
    const fixture = await createWorkspaceFixture(db.orm);
    memberSecrets.personal = (await makePersonalToken(db, fixture)).secret;
    memberSecrets.access = (await makeConnection(db, fixture)).secret;
    // The account lists every team of the workspace and is made by its owner: the most a token can ever be.
    ({ secret } = await makeServiceTokenIn(db, a.workspaceId, a.ownerId, [
      a.teams.eng,
      a.teams.ops,
      a.teams.pub,
    ]));
  });

  for (const c of ENDPOINTS) {
    it(`a valid token on ${c.name}: 401 unauthenticated`, async () => {
      const own = await world.attempt(world.a, 'owner', c);

      // The ids are the token's own workspace's: the refusal is not a mismatch, the credential is simply not one.
      const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${secret}` });

      expect(res).toEqual({ status: 401, error: 'unauthenticated' });
    });

    // A member's token (personal, or the access token of a connection) is no more a credential for the cookie API
    // than a service token is: it opens /mcp and nothing else.
    it(`a personal token and an access token on ${c.name}: 401 unauthenticated`, async () => {
      const own = await world.attempt(world.a, 'owner', c);

      for (const member of [memberSecrets.personal, memberSecrets.access]) {
        const res = await world.send(c, own.ids, undefined, { authorization: `Bearer ${member}` });
        expect(res).toEqual({ status: 401, error: 'unauthenticated' });
      }
    });
  }

  it('a token next to a valid session changes nothing: the cookie decides, as the person', async () => {
    const c = ENDPOINTS.find((e) => e.name === 'members: list');
    if (!c) throw new Error('no members: list case');
    const owner = await world.attempt(world.a, 'owner', c);
    const guest = await world.attempt(world.a, 'guest', c);

    const asOwner = await world.send(c, owner.ids, owner.cookie, {
      authorization: `Bearer ${secret}`,
    });
    const asGuest = await world.send(c, guest.ids, guest.cookie, {
      authorization: `Bearer ${secret}`,
    });

    // The guest is refused although the header holds a token of an account that is also a guest of every team.
    expect(asOwner.status).toBe(200);
    expect(asGuest.status).toBe(403);
  });
});

// ---- the table of callers ----

describe.skipIf(!databaseUrl)(
  'every v1 route answers each kind of caller as the table says',
  () => {
    const getDb = useSharedDatabase();

    const callers = () => createV1Callers(getDb());

    for (const c of V1_ENDPOINTS) {
      it(`${c.name}: ${Object.entries(c.expect)
        .map(([kind, status]) => `${kind} ${status}`)
        .join(', ')}`, async () => {
        const { t, headers, ids } = await callers();
        const sent = c.request?.(ids) ?? { path: c.path };

        for (const [kind, status] of Object.entries(c.expect) as Array<[V1CallerKind, number]>) {
          const { cookie, ...rest } = headers[kind];
          const res = await t.request(c.method, sent.path, sent.body, {
            origin: null,
            cookie,
            headers: { ...rest, ...sent.headers },
          });
          expect(res.status, `${kind} on ${c.name}`).toBe(status);
          expect(res.headers.get('cache-control'), `${kind} on ${c.name}`).toBe('no-store');
        }
      });
    }

    it('revoked, deactivatedAccount, noToken, cookieOnly and garbage are 401 on every v1 route, whatever the table says', async () => {
      const { t, headers, ids } = await callers();
      // Also for the paths that do not exist and the methods that are not taken: nothing tells these callers more.
      const probes = [
        ...V1_ENDPOINTS.map((c) => [c.method, c.request?.(ids).path ?? c.path] as const),
        ['GET', '/api/v1/nope'],
        ['POST', '/api/v1/me'],
        ['DELETE', '/api/v1/issues/00000000-0000-4000-8000-000000000000'],
      ];
      for (const kind of V1_UNAUTHENTICATED) {
        for (const [method, path] of probes) {
          const { cookie, ...rest } = headers[kind];
          const res = await t.request(method, path, method === 'GET' ? undefined : {}, {
            origin: null,
            cookie,
            headers: rest,
          });
          expect(res.status, `${kind} ${method} ${path}`).toBe(401);
          expect(await res.json(), `${kind} ${method} ${path}`).toEqual({
            error: 'unauthenticated',
            message: 'Sign in to continue.',
          });
        }
      }
    });
  },
);

describe.skipIf(!databaseUrl)('a member token is no credential for /api/v1', () => {
  const getDb = useSharedDatabase();

  it('a personal token at /api/v1 answers 401 like an unknown token', async () => {
    const db = getDb();
    const { t, headers, ids } = await createV1Callers(db);
    const f = await createWorkspaceFixture(db.orm);
    const personal = await makePersonalToken(db, f, { scopes: ['read', 'write', 'handoffs'] });
    const access = await makeConnection(db, f, { scopes: ['read', 'write', 'handoffs'] });
    const probes = [
      ...V1_ENDPOINTS.map((c) => [c.method, c.request?.(ids).path ?? c.path] as const),
      ['GET', '/api/v1/nope'],
    ];

    for (const [method, path] of probes) {
      const answer = async (authorization: string) => {
        const res = await t.request(method, path, method === 'GET' ? undefined : {}, {
          origin: null,
          headers: { authorization },
        });
        return { status: res.status, body: await res.json() };
      };
      const unknown = await answer(headers.garbage.authorization ?? '');
      expect(unknown.status, `${method} ${path}`).toBe(401);

      expect(await answer(`Bearer ${personal.secret}`), `personal ${method} ${path}`).toEqual(
        unknown,
      );
      expect(await answer(`Bearer ${access.secret}`), `access ${method} ${path}`).toEqual(unknown);
    }
  });
});

// ---- what a token can reach ----

describe.skipIf(!databaseUrl)('what a service token can reach', () => {
  const getDb = useSharedDatabase();

  /** The caller of a bearer token, as /api/v1 builds it. */
  async function callerOf(db: Db, secret: string) {
    const caller = await createServiceTokenAuth({ orm: db.orm }).authenticate(
      new Request('http://localhost/api/v1/me', { headers: { authorization: `Bearer ${secret}` } }),
    );
    if (!caller) throw new Error('the token did not authenticate');
    return caller;
  }

  it('listedTeam reads A and gets 404 for a team B id', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const { secret } = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id] });
    const { actor } = await callerOf(db, secret);

    const own = await listIssues(db.orm, actor, { teamId: f.teams.eng.id, settleMs: 0 });
    const theirs = await listIssues(db.orm, actor, { teamId: f.teams.ops.id });

    expect(own.ok && own.value.issues.length).toBe(3);
    expect(theirs).toMatchObject({ ok: false, status: 404, code: 'not_found' });
  });

  it('unlistedTeam sees none of A: the list holds only its own team, A is 404', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const { secret } = await makeServiceToken(db, f, { teamIds: [f.teams.ops.id] });
    const { actor } = await callerOf(db, secret);

    const all = await listIssues(db.orm, actor, { settleMs: 0 });
    const eng = await listIssues(db.orm, actor, { teamId: f.teams.eng.id, settleMs: 0 });

    expect(all.ok && new Set(all.value.issues.map((issue) => issue.teamId))).toEqual(
      new Set([f.teams.ops.id]),
    );
    expect(eng).toMatchObject({ ok: false, status: 404, code: 'not_found' });
  });

  it('otherWorkspace gets 404 for every id of workspace 1, the same as for an id that does not exist', async () => {
    const db = getDb();
    const one = await createWorkspaceFixture(db.orm);
    const two = await createWorkspaceFixture(db.orm);
    const { secret } = await makeServiceToken(db, two, { teamIds: [two.teams.eng.id] });
    const { actor } = await callerOf(db, secret);

    for (const teamId of [one.teams.eng.id, one.teams.ops.id]) {
      const res = await listIssues(db.orm, actor, { teamId });
      expect(res).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    }
    const nowhere = await listIssues(db.orm, actor, {
      teamId: '99999999-9999-4999-8999-999999999999',
    });
    expect(nowhere).toMatchObject({ ok: false, status: 404, code: 'not_found' });
    const mine = await listIssues(db.orm, actor, { settleMs: 0 });
    expect(mine.ok && mine.value.issues.every((issue) => issue.teamId === two.teams.eng.id)).toBe(
      true,
    );
  });

  it("removing the account from a team removes that team's issues from its next list", async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id] });
    const before = await callerOf(db, made.secret);
    expect(
      (await listIssues(db.orm, before.actor, { teamId: f.teams.eng.id, settleMs: 0 })).ok,
    ).toBe(true);

    successOf(await setServiceAccountTeams(db.orm, made.owner, made.accountId, []));

    // The same token, the next request: it authenticates and holds nothing.
    const after = await callerOf(db, made.secret);
    expect(await listIssues(db.orm, after.actor, { teamId: f.teams.eng.id })).toMatchObject({
      ok: false,
      status: 404,
    });
    const all = await listIssues(db.orm, after.actor, { settleMs: 0 });
    expect(all.ok && all.value.issues).toEqual([]);
  });

  it('a token can edit only the issues its account created, through any of its tokens', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f, { teamIds: [f.teams.eng.id] });
    const second = successOf(
      await createServiceToken(db.orm, made.owner, made.accountId, { name: 'second' }),
    );
    const viaFirst = (await callerOf(db, made.secret)).actor;
    const viaSecond = (await callerOf(db, second.secret)).actor;
    expect(viaFirst.client).toBe('api');

    const created = await createIssue(db.orm, viaFirst, {
      teamId: f.teams.eng.id,
      title: 'Made by the integrator',
    });
    if (!created.ok) throw new Error(`create refused: ${created.error.code}`);

    // Its own issue: editable through either token.
    expect(
      (await updateIssue(db.orm, viaFirst, created.body.issue.id, { title: 'First' })).ok,
    ).toBe(true);
    expect(
      (await updateIssue(db.orm, viaSecond, created.body.issue.id, { title: 'Second' })).ok,
    ).toBe(true);
    // An issue a person made in the same team: readable, never editable.
    const personsIssue = f.issues.eng[0];
    if (!personsIssue) throw new Error('no fixture issue');
    expect(
      await updateIssue(db.orm, viaFirst, personsIssue.id, { title: 'Hijacked' }),
    ).toMatchObject({
      ok: false,
      status: 403,
      code: 'forbidden',
    });
    // Everything it wrote says it came through the API, and the account is the actor.
    const activity = await db.orm
      .select()
      .from(issueActivity)
      .where(eq(issueActivity.issueId, created.body.issue.id));
    expect(activity.length).toBeGreaterThan(0);
    for (const row of activity) {
      expect(row.client).toBe('api');
      expect(row.actorId).toBe(made.accountId);
    }
  });
});

// ---- where a service account could have slipped into a rule written for people ----

describe.skipIf(!databaseUrl)('a service account is never a person', () => {
  const getDb = useSharedDatabase();

  async function setup(
    opts: { teamIds?: (f: Awaited<ReturnType<typeof createWorkspaceFixture>>) => string[] } = {},
  ) {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const made = await makeServiceToken(db, f, {
      teamIds: opts.teamIds?.(f) ?? [f.teams.eng.id],
    });
    const [account] = await db.orm.select().from(member).where(eq(member.id, made.accountId));
    if (!account) throw new Error('no account');
    const stored = async () => {
      const [row] = await db.orm.select().from(member).where(eq(member.id, made.accountId));
      return row;
    };
    return { db, f, ...made, email: account.email, stored };
  }

  it('cannot request a sign-in link: no token is made and no mail is sent, the answer is the one for an unknown address', async () => {
    const { db, f, email } = await setup();
    const now = new Date();
    const t = createAuthTestApp(db);

    const issued = await issueMagicLink(db.orm, { email, now });
    const viaHttp = await t.post('/api/auth/magic-link', { email });
    const unknown = await t.post('/api/auth/magic-link', {
      email: `nobody-${Date.now()}@example.test`,
    });
    await t.flush();

    expect(issued).toBeNull();
    expect(viaHttp.status).toBe(unknown.status);
    expect(await viaHttp.text()).toBe(await unknown.text());
    expect(t.mailer.sent).toEqual([]);
    expect(
      await db.orm.select().from(loginToken).where(eq(loginToken.workspaceId, f.workspaceId)),
    ).toEqual([]);
  });

  it('cannot sign in with a link row that exists anyway: the preview is empty, consuming opens no session', async () => {
    const { db, f, accountId } = await setup();
    const token = generateToken();
    await db.orm.insert(loginToken).values({
      workspaceId: f.workspaceId,
      memberId: accountId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const now = new Date();

    const preview = await previewMagicLink(db.orm, { token, now });
    const consumed = await consumeMagicLink(db.orm, { token, now, userAgent: null });

    expect(preview).toBeNull();
    expect(consumed).toBeNull();
    expect(await db.orm.select().from(session).where(eq(session.memberId, accountId))).toEqual([]);
  });

  it('cannot hold a session: createSessionsForMembers skips it, and keeps opening the people next to it', async () => {
    const { db, f, accountId } = await setup();
    const now = new Date();

    const token = await db.orm.transaction((tx) =>
      createSessionsForMembers(
        tx,
        [
          { workspaceId: f.workspaceId, memberId: accountId },
          { workspaceId: f.workspaceId, memberId: f.members.member.id },
        ],
        { now, userAgent: null },
      ),
    );
    const onlyAccount = await db.orm.transaction((tx) =>
      createSessionsForMembers(tx, [{ workspaceId: f.workspaceId, memberId: accountId }], {
        now,
        userAgent: null,
      }),
    );

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(onlyAccount).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await db.orm.select().from(session).where(eq(session.memberId, accountId))).toEqual([]);
    const people = await db.orm
      .select()
      .from(session)
      .where(eq(session.workspaceId, f.workspaceId));
    expect(people.map((row) => row.memberId)).toEqual([f.members.member.id]);
  });

  it('is refused by the session resolver even when a session row exists for it', async () => {
    const { db, f, accountId } = await setup();
    const t = createAuthTestApp(db);
    const { cookie } = await openSession(db.orm, f.workspaceId, accountId);

    const actor = await t.auth.resolveActor(
      new Request(`${t.origin}/x`, { headers: { cookie } }),
      f.workspaceId,
    );
    const members = await t.get(`/api/w/${f.workspaceId}/members`, { cookie });
    const me = await t.get('/api/v1/me', { cookie });

    expect(actor).toBeNull();
    expect(members.status).toBe(401);
    expect(me.status).toBe(401);
  });

  it('cannot be invited: createInvite answers as for an existing member, for its address, a deactivated one and any reserved address', async () => {
    const { db, f, owner, accountId, email } = await setup();
    const now = new Date();
    const invitation = (address: string) =>
      createInvite(db.orm, owner, { email: address, role: 'member', teamIds: [] }, { now });

    expect(await invitation(email)).toEqual(refusal('already_member', 409));
    // Deactivated, it would be "a returning member" to reactivate: it is not.
    successOf(await deactivateServiceAccount(db.orm, owner, accountId));
    expect(await invitation(email)).toEqual(refusal('already_member', 409));
    expect(await invitation('anybody@service.invalid')).toEqual(refusal('already_member', 409));
    expect(await invitation('Anybody@Service.Invalid')).toEqual(refusal('already_member', 409));
    expect(await db.orm.select().from(invite).where(eq(invite.workspaceId, f.workspaceId))).toEqual(
      [],
    );
  });

  it('cannot be brought back by an accepted invite either: 409, the account stays what it is', async () => {
    const { db, f, owner, accountId, email, stored } = await setup();
    successOf(await deactivateServiceAccount(db.orm, owner, accountId));
    const token = generateToken();
    // An invite row that createInvite would never have made (made directly): accepting it must not touch the account.
    await db.orm.insert(invite).values({
      workspaceId: f.workspaceId,
      email,
      role: 'member',
      tokenHash: hashToken(token),
      invitedBy: f.members.owner.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const accepted = await acceptInvite(db.orm, {
      token,
      name: 'Back',
      now: new Date(),
      userAgent: null,
    });

    expect(accepted).toEqual(refusal('already_member', 409));
    expect(await stored()).toMatchObject({ kind: 'service', role: 'guest' });
    expect((await stored())?.deactivatedAt).not.toBeNull();
    expect(await db.orm.select().from(session).where(eq(session.memberId, accountId))).toEqual([]);
  });

  it('cannot be an assignee or a subscriber, and is not made a follower of what it creates', async () => {
    const { db, f, owner, accountId, secret } = await setup();
    const ownerActor = await actorOf(db, f.workspaceId, f.members.owner.id);
    const creator = await personActorOf(db, f, 'owner');
    const target = f.issues.eng[0];
    if (!target) throw new Error('no fixture issue');
    const viaToken = (
      await createServiceTokenAuth({ orm: db.orm }).authenticate(
        new Request('http://localhost/api/v1/me', {
          headers: { authorization: `Bearer ${secret}` },
        }),
      )
    )?.actor;
    if (!viaToken) throw new Error('no caller');
    expect(owner.memberId).toBe(ownerActor.memberId);

    const asAssignee = await createIssue(db.orm, creator, {
      teamId: f.teams.eng.id,
      title: 'x',
      assigneeId: accountId,
    });
    const asSubscriber = await createIssue(db.orm, creator, {
      teamId: f.teams.eng.id,
      title: 'x',
      subscriberIds: [accountId],
    });
    const reassigned = await updateIssue(db.orm, creator, target.id, { assigneeId: accountId });
    const subscribed = await addSubscriber(db.orm, creator, target.id, accountId);
    const subscribedSelf = await addSubscriber(db.orm, viaToken, target.id, accountId);
    const made = await createIssue(db.orm, viaToken, {
      teamId: f.teams.eng.id,
      title: 'From the integrator',
    });

    for (const refused of [asAssignee, asSubscriber]) {
      expect(refused.ok).toBe(false);
      expect(!refused.ok && refused.error).toMatchObject({
        status: 422,
        code: 'invalid_reference',
      });
    }
    expect(reassigned).toMatchObject({ ok: false, status: 400, code: 'invalid_assignee' });
    expect(subscribed).toMatchObject({ ok: false, status: 422, code: 'invalid_reference' });
    expect(subscribedSelf).toMatchObject({ ok: false, status: 422, code: 'invalid_reference' });
    expect(made.ok).toBe(true);
    expect(
      await db.orm.select().from(issueSubscriber).where(eq(issueSubscriber.memberId, accountId)),
    ).toEqual([]);
  });

  it('is left out of the mention candidates and of the member list', async () => {
    const { db, f, accountId } = await setup();
    const owner = await actorOf(db, f.workspaceId, f.members.owner.id);
    const asker = await personActorOf(db, f, 'owner');

    const mentions = await listMentionCandidates(db.orm, asker, f.teams.eng.id);
    const members = successOf(await listMembers(db.orm, owner));

    expect(mentions.ok && mentions.value.length).toBeGreaterThan(0);
    expect(mentions.ok && mentions.value.some((candidate) => candidate.id === accountId)).toBe(
      false,
    );
    expect(members.some((row) => row.id === accountId)).toBe(false);
    expect(members.length).toBe(5);
  });

  it('cannot be reached through the member admin paths: changeMemberRole and setMemberActive answer 404 and write nothing', async () => {
    const { db, f, owner, accountId, stored } = await setup();
    const before = await db.orm
      .select()
      .from(auditLog)
      .where(eq(auditLog.workspaceId, f.workspaceId));

    for (const role of ['owner', 'admin', 'member', 'guest'] as const) {
      expect(await changeMemberRole(db.orm, owner, accountId, role)).toEqual(
        refusal('not_found', 404),
      );
    }
    expect(await setMemberActive(db.orm, owner, accountId, false)).toEqual(
      refusal('not_found', 404),
    );
    // Reactivating through the people route would revive every non-revoked token and skip the account's own audit.
    successOf(await deactivateServiceAccount(db.orm, owner, accountId));
    expect(await setMemberActive(db.orm, owner, accountId, true)).toEqual(
      refusal('not_found', 404),
    );

    expect(await stored()).toMatchObject({ role: 'guest', kind: 'service' });
    expect((await stored())?.deactivatedAt).not.toBeNull();
    const after = await db.orm
      .select()
      .from(auditLog)
      .where(eq(auditLog.workspaceId, f.workspaceId));
    expect(after.filter((row) => row.action.startsWith('member.'))).toEqual(
      before.filter((row) => row.action.startsWith('member.')),
    );
  });

  it('cannot be reached through the team member paths: add and remove answer 404 before they write', async () => {
    const { db, f, owner, accountId } = await setup({
      teamIds: (f) => [f.teams.eng.id, f.teams.ops.id],
    });

    const [third] = await db.orm
      .insert(team)
      .values({ workspaceId: f.workspaceId, key: 'THIRD', name: 'A third team' })
      .returning({ id: team.id });
    expect(await addTeamMember(db.orm, owner, third?.id as string, accountId)).toEqual(
      refusal('not_found', 404),
    );
    expect(await removeTeamMember(db.orm, owner, f.teams.eng.id, accountId)).toEqual(
      refusal('not_found', 404),
    );
    expect(await removeTeamMember(db.orm, owner, f.teams.ops.id, accountId)).toEqual(
      refusal('not_found', 404),
    );

    const rows = await db.orm.select().from(teamMember).where(eq(teamMember.memberId, accountId));
    expect(rows.map((row) => row.teamId).sort()).toEqual([f.teams.eng.id, f.teams.ops.id].sort());
    expect(rows.some((row) => row.teamId === third?.id)).toBe(false);
  });

  it('has no way to become an owner: there is no ownership transfer, and the role route refuses it', async () => {
    const { db, owner, accountId } = await setup();

    expect(await changeMemberRole(db.orm, owner, accountId, 'owner')).toEqual(
      refusal('not_found', 404),
    );
    const [row] = await db.orm
      .select()
      .from(member)
      .where(and(eq(member.id, accountId), eq(member.role, 'guest')));
    expect(row?.kind).toBe('service');
  });
});
