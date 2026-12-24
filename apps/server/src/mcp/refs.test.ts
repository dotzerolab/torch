import { cycle, handoff, member } from '@torch/shared/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { sendHandoff } from '../handoffs/send.ts';
import { loadClientActor } from '../permissions/load-actor.ts';
import { createProject } from '../projects/service.ts';
import { addMember, createWorkspaceFixture } from '../test/fixtures.ts';
import { actorOf, makeIssue } from '../test/issue-helpers.ts';
import { makeServiceToken } from '../test/service-tokens.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import {
  resolveCycleRef,
  resolveHandoffRef,
  resolveIssueRef,
  resolveMemberRef,
  resolveProjectRef,
  resolveTeamRef,
} from './refs.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/refs.test] SKIPPED the reference tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

describe.skipIf(!databaseUrl)('references', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const as = (who: keyof typeof f.members) => actorOf(db, f, who, 'mcp');
    return { db, f, as };
  }

  it('a team resolves by key (any case) or id, and a private team resolves to null for a non-member', async () => {
    const { db, f, as } = await setup();
    const member = await as('member');
    expect(await resolveTeamRef(db.orm, member, 'ENG')).toBe(f.teams.eng.id);
    expect(await resolveTeamRef(db.orm, member, 'eng')).toBe(f.teams.eng.id);
    expect(await resolveTeamRef(db.orm, member, f.teams.eng.id)).toBe(f.teams.eng.id);
    expect(await resolveTeamRef(db.orm, member, 'OPS')).toBe(f.teams.ops.id);
    const admin = await as('admin');
    expect(await resolveTeamRef(db.orm, admin, 'OPS')).toBeNull();
    expect(await resolveTeamRef(db.orm, admin, f.teams.ops.id)).toBeNull();
    // "Missing" and "not visible" are the same answer.
    expect(await resolveTeamRef(db.orm, admin, 'ZZZ')).toBeNull();
    expect(await resolveTeamRef(db.orm, admin, crypto.randomUUID())).toBeNull();
    expect(await resolveTeamRef(db.orm, admin, "'; select 1 --")).toBeNull();
  });

  it('an issue of a private team resolves to null for a non-member', async () => {
    const { db, f, as } = await setup();
    const secret = await makeIssue(db, f, f.teams.ops.id, 'Private matter');
    const open = await makeIssue(db, f, f.teams.eng.id, 'Open matter');
    const member = await as('member');
    const admin = await as('admin');
    expect(await resolveIssueRef(db.orm, member, `OPS-${secret.number}`)).toBe(secret.id);
    expect(await resolveIssueRef(db.orm, member, secret.id)).toBe(secret.id);
    expect(await resolveIssueRef(db.orm, admin, `OPS-${secret.number}`)).toBeNull();
    expect(await resolveIssueRef(db.orm, admin, secret.id)).toBeNull();
    expect(await resolveIssueRef(db.orm, admin, `ENG-${open.number}`)).toBe(open.id);
    expect(await resolveIssueRef(db.orm, admin, 'ENG-999999')).toBeNull();
    expect(await resolveIssueRef(db.orm, admin, 'nonsense')).toBeNull();
  });

  it('a handoff ref of a non-party resolves to null even for an owner', async () => {
    const { db, f } = await setup();
    const sender = await loadClientActor(db.orm, f.workspaceId, f.members.member.id, 'web');
    if (!sender) throw new Error('no sender');
    const sent = await sendHandoff(
      db.orm,
      sender,
      {
        title: 'Private handoff',
        body: 'Only for the two of us.',
        recipientIds: [f.members.admin.id],
      },
      { idempotencyKey: 'refs-test-1', now: () => new Date(Date.now() - 120_000) },
    );
    if (!sent.ok) throw new Error(`setup: ${sent.code}`);
    await db.orm
      .update(handoff)
      .set({ releasedAt: new Date() })
      .where(eq(handoff.id, sent.value.id));
    const [row] = await db.orm.select().from(handoff).where(eq(handoff.id, sent.value.id));
    const ref = `H-${row?.number}`;

    expect(await resolveHandoffRef(db.orm, await actorOf(db, f, 'member', 'mcp'), ref)).toBe(
      sent.value.id,
    );
    expect(
      await resolveHandoffRef(db.orm, await actorOf(db, f, 'admin', 'mcp'), ref.toLowerCase()),
    ).toBe(sent.value.id);
    expect(
      await resolveHandoffRef(db.orm, await actorOf(db, f, 'admin', 'mcp'), sent.value.id),
    ).toBe(sent.value.id);
    // Not a party: not the owner, not another member, whatever the role.
    for (const who of ['owner', 'guest'] as const) {
      const actor = await actorOf(db, f, who, 'mcp');
      expect(await resolveHandoffRef(db.orm, actor, ref), who).toBeNull();
      expect(await resolveHandoffRef(db.orm, actor, sent.value.id), who).toBeNull();
    }
    expect(
      await resolveHandoffRef(db.orm, await actorOf(db, f, 'owner', 'mcp'), 'H-99999'),
    ).toBeNull();
  });

  it('me, an id and (for an admin) an email resolve; an email of a member in another workspace resolves to null', async () => {
    const { db, f, as } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const admin = await as('admin');
    const emailOf = async (id: string) => {
      const [row] = await db.orm
        .select({ email: member.email })
        .from(member)
        .where(eq(member.id, id));
      return row?.email ?? '';
    };
    const memberEmail = await emailOf(f.members.member.id);
    const adminEmail = await emailOf(f.members.admin.id);
    const otherEmail = await emailOf(other.members.member.id);
    expect(await resolveMemberRef(db.orm, admin, 'me')).toBe(f.members.admin.id);
    expect(await resolveMemberRef(db.orm, admin, f.members.member.id)).toBe(f.members.member.id);
    expect(await resolveMemberRef(db.orm, admin, memberEmail)).toBe(f.members.member.id);
    expect(await resolveMemberRef(db.orm, admin, ` ${memberEmail.toUpperCase()} `)).toBe(
      f.members.member.id,
    );
    // The same address exists in the other workspace: it is not found here, and the other one's id is not either.
    expect(await resolveMemberRef(db.orm, admin, other.members.member.id)).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, 'nobody@example.test')).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, otherEmail)).toBeNull();
    // An email is administrative data: only an owner or admin may look a person up by it.
    expect(await resolveMemberRef(db.orm, await as('member'), adminEmail)).toBeNull();
    expect(await resolveMemberRef(db.orm, await as('member'), f.members.admin.id)).toBe(
      f.members.admin.id,
    );
  });

  it('a person resolves by @handle or by a bare handle, for every role, with the same visibility and the same null', async () => {
    const { db, f, as } = await setup();
    const other = await createWorkspaceFixture(db.orm);
    const handleOf = async (id: string) => {
      const [row] = await db.orm
        .select({ handle: member.handle })
        .from(member)
        .where(eq(member.id, id));
      return row?.handle ?? '';
    };
    const memberHandle = await handleOf(f.members.member.id);
    const outsiderHandle = await handleOf(f.members.outsider.id);
    // The fixture names its people after their role in every workspace, so the other workspace gets a person nobody here has.
    const stranger = await addMember(db.orm, other.workspaceId, 'member');
    const otherHandle = stranger.handle;
    expect(otherHandle).not.toBe(memberHandle);
    expect(memberHandle).not.toBe('');
    // Unlike an email, a handle is public inside the workspace: a plain member and a guest may use it.
    for (const who of ['admin', 'member', 'guest'] as const) {
      const actor = await as(who);
      expect(await resolveMemberRef(db.orm, actor, `@${memberHandle}`), who).toBe(
        f.members.member.id,
      );
      expect(await resolveMemberRef(db.orm, actor, memberHandle), who).toBe(f.members.member.id);
    }
    const admin = await as('admin');
    expect(await resolveMemberRef(db.orm, admin, ` @${memberHandle.toUpperCase()} `)).toBe(
      f.members.member.id,
    );
    // Nobody, a handle of another workspace, and text that is no handle at all: one answer.
    expect(await resolveMemberRef(db.orm, admin, '@nobody-here')).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, `@${otherHandle}`)).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, '@')).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, '@@x')).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, "@x'; select 1 --")).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, `@${'a'.repeat(200)}`)).toBeNull();
    // The visibility rule is the one of ids: a guest does not see a person outside their teams.
    const guest = await as('guest');
    expect(await resolveMemberRef(db.orm, guest, `@${outsiderHandle}`)).toBeNull();
    expect(await resolveMemberRef(db.orm, guest, outsiderHandle)).toBeNull();
    expect(await resolveMemberRef(db.orm, admin, `@${outsiderHandle}`)).toBe(f.members.outsider.id);
    // A service account is never a person here.
    const service = await makeServiceToken(db, f);
    const serviceHandle = await handleOf(service.accountId);
    expect(serviceHandle).not.toBe('');
    expect(await resolveMemberRef(db.orm, admin, `@${serviceHandle}`)).toBeNull();
    // `me` keeps meaning the caller.
    expect(await resolveMemberRef(db.orm, admin, 'me')).toBe(f.members.admin.id);
  });

  it('a guest cannot resolve a person outside their teams, and a service account never resolves', async () => {
    const { db, f, as } = await setup();
    const guest = await as('guest');
    expect(await resolveMemberRef(db.orm, guest, 'me')).toBe(f.members.guest.id);
    // In ENG with the guest:
    expect(await resolveMemberRef(db.orm, guest, f.members.member.id)).toBe(f.members.member.id);
    // In no team at all: not found.
    expect(await resolveMemberRef(db.orm, guest, f.members.outsider.id)).toBeNull();
    const service = await makeServiceToken(db, f);
    expect(await resolveMemberRef(db.orm, await as('admin'), service.accountId)).toBeNull();
  });

  it('a project and a cycle resolve only for someone who sees one of their teams', async () => {
    const { db, f, as } = await setup();
    const created = await createProject(db.orm, await as('member'), {
      name: 'Hidden project',
      teamIds: [f.teams.ops.id],
    });
    if (!created.ok) throw new Error('project setup');
    const hidden = created.value;
    const [secretCycle] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams.ops.id,
        number: 1,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 86_400_000),
        timezone: 'UTC',
      })
      .returning();
    if (!secretCycle) throw new Error('cycle setup');
    const member = await as('member');
    const admin = await as('admin');
    expect(await resolveProjectRef(db.orm, member, hidden.id)).toBe(hidden.id);
    expect(await resolveProjectRef(db.orm, admin, hidden.id)).toBeNull();
    expect(await resolveProjectRef(db.orm, admin, 'not-an-id')).toBeNull();
    expect(await resolveCycleRef(db.orm, member, secretCycle.id)).toBe(secretCycle.id);
    expect(await resolveCycleRef(db.orm, admin, secretCycle.id)).toBeNull();
    expect(await resolveCycleRef(db.orm, admin, crypto.randomUUID())).toBeNull();
  });
});
