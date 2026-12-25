// The world of the tool matrix: two workspaces, seven people (six in the first, one in the second), and one object of
// each kind in each team, so a test can ask "who may call this tool on that object" and read the answer off the
// permission rules. Synthetic data only. Secrets are made at run time; nothing here is a real token.
import {
  type CycleRow,
  cycle,
  handoff,
  type IssueRow,
  type LabelRow,
  type MemberRole,
  notification,
  type TeamRow,
} from '@torch/shared/db/schema';
import { DEFAULT_DISPLAY } from '@torch/shared/views';
import { eq } from 'drizzle-orm';
import type { Db } from '../db.ts';
import { sendHandoff } from '../handoffs/send.ts';
import { loadClientActor } from '../permissions/load-actor.ts';
import { createProject } from '../projects/service.ts';
import { createView } from '../views/service.ts';
import { addMember, createWorkspaceFixture, type WorkspaceFixture } from './fixtures.ts';
import { actorOf, makeIssue, newLabel } from './issue-helpers.ts';
import { makePersonalToken } from './member-tokens.ts';

/**
 * Who calls. In the first workspace: an owner (both teams), an admin (the public team only: an admin is not a member of
 * a private team), a `member` of both teams, a `publicMember` of the public team only, a guest of the public team and an
 * outsider (role member, in no team). `stranger` belongs to the second workspace and must see nothing of the first.
 */
export const PEOPLE = [
  'owner',
  'admin',
  'member',
  'publicMember',
  'guest',
  'outsider',
  'stranger',
] as const;
export type PersonKey = (typeof PEOPLE)[number];

export type McpPerson = {
  key: PersonKey;
  memberId: string;
  workspaceId: string;
  role: MemberRole;
  /** A personal token of the person holding every scope a client may be offered. Never printed. */
  secret: string;
};

type Scoped<T> = { public: T; private: T; other: T };

export type McpWorld = {
  w1: WorkspaceFixture;
  w2: WorkspaceFixture;
  people: Record<PersonKey, McpPerson>;
  /** `public` and `private` are teams of the first workspace, `other` is the team of the second. */
  teams: Scoped<TeamRow>;
  issues: Scoped<IssueRow> & {
    ref: Scoped<string>;
    /** In the shared project: one of the private team and one of the public team. */
    sharedPrivate: IssueRow;
    sharedPublic: IssueRow;
  };
  labels: Scoped<LabelRow>;
  cycles: Scoped<CycleRow>;
  /** `shared` belongs to the public team and to the private one (its private-team issue is `issues.sharedPrivate`). */
  projects: Scoped<{ id: string; name: string }> & { shared: { id: string; name: string } };
  views: {
    /** Shared, in the public team. */
    shared: string;
    /** Personal view of `member` in the public team. */
    personal: string;
    /** Shared, in the private team. */
    sharedPrivate: string;
    /** Shared in the public team, its filter names the label of the private team. */
    filteredOnPrivate: string;
    /** Shared, in the second workspace. */
    other: string;
  };
  /** One unread notification of each person (an issue of their own workspace), and `member`'s read one. */
  notifications: Record<PersonKey, string> & { memberRead: string };
  /** A handoff sent by `member` to `admin` and released. */
  handoff: { id: string; ref: string };
  /** Text that exists only in an object some people cannot see: it must never appear in an answer to them. */
  secrets: string[];
};

const CLIENT = 'mcp' as const;

async function viewOf(
  db: Db,
  f: WorkspaceFixture,
  who: 'member' | 'owner',
  input: { name: string; teamId: string; shared: boolean; filters?: Record<string, unknown> },
): Promise<string> {
  const created = await createView(db.orm, await actorOf(db, f, who, CLIENT), {
    name: input.name,
    teamId: input.teamId,
    filters: input.filters ?? {},
    display: DEFAULT_DISPLAY,
    shared: input.shared,
  });
  if (!created.ok) throw new Error(`setup: createView refused: ${created.code}`);
  return created.value.id;
}

async function cycleOf(
  db: Db,
  f: WorkspaceFixture,
  team: TeamRow,
  name: string,
): Promise<CycleRow> {
  const [row] = await db.orm
    .insert(cycle)
    .values({
      workspaceId: f.workspaceId,
      teamId: team.id,
      number: 1,
      name,
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 14 * 86_400_000),
      timezone: 'UTC',
    })
    .returning();
  if (!row) throw new Error('setup: cycle insert returned no row');
  return row;
}

async function projectOf(
  db: Db,
  f: WorkspaceFixture,
  who: 'member' | 'owner',
  name: string,
  ...teamIds: string[]
) {
  const created = await createProject(db.orm, await actorOf(db, f, who, CLIENT), {
    name,
    teamIds,
  });
  if (!created.ok) throw new Error(`setup: createProject refused: ${created.code}`);
  return { id: created.value.id, name };
}

/** Builds both workspaces and every object. Each call makes a fresh world (random slugs and emails). */
export async function seedMcpWorld(db: Db): Promise<McpWorld> {
  const w1 = await createWorkspaceFixture(db.orm);
  const w2 = await createWorkspaceFixture(db.orm);
  const publicMember = await addMember(db.orm, w1.workspaceId, 'member', {
    teamIds: [w1.teams.eng.id],
  });

  // One of each in each team. The titles say what they are, so a leak is readable in a failure.
  const issuePublic = await makeIssue(db, w1, w1.teams.eng.id, 'World public issue');
  const issuePrivate = await makeIssue(db, w1, w1.teams.ops.id, 'World private issue');
  const issueOther = await makeIssue(db, w2, w2.teams.eng.id, 'World other workspace issue');
  // The second workspace has a private team of the same key too, and an issue in it with the number the first one has.
  await makeIssue(db, w2, w2.teams.ops.id, 'World other private issue', {}, 'member');
  const labelPublic = await newLabel(db, w1, 'world-public-label', { teamId: w1.teams.eng.id });
  const labelPrivate = await newLabel(db, w1, 'world-private-label', { teamId: w1.teams.ops.id });
  const labelOther = await newLabel(db, w2, 'world-other-label', { teamId: w2.teams.eng.id });

  const views = {
    shared: await viewOf(db, w1, 'member', {
      name: 'World shared view',
      teamId: w1.teams.eng.id,
      shared: true,
    }),
    personal: await viewOf(db, w1, 'member', {
      name: 'World personal view',
      teamId: w1.teams.eng.id,
      shared: false,
    }),
    sharedPrivate: await viewOf(db, w1, 'member', {
      name: 'World private team view',
      teamId: w1.teams.ops.id,
      shared: true,
    }),
    filteredOnPrivate: await viewOf(db, w1, 'member', {
      name: 'World view on the private label',
      teamId: w1.teams.eng.id,
      shared: true,
      filters: { label: [labelPrivate.id] },
    }),
    other: await viewOf(db, w2, 'owner', {
      name: 'World other workspace view',
      teamId: w2.teams.eng.id,
      shared: true,
    }),
  };

  const projects = {
    public: await projectOf(db, w1, 'member', 'World public project', w1.teams.eng.id),
    private: await projectOf(db, w1, 'member', 'World private project', w1.teams.ops.id),
    other: await projectOf(db, w2, 'owner', 'World other workspace project', w2.teams.eng.id),
    // Seen through the public team by everybody who sees that team; the private team is never named to them.
    shared: await projectOf(
      db,
      w1,
      'member',
      'World shared project',
      w1.teams.eng.id,
      w1.teams.ops.id,
    ),
  };
  const sharedPrivate = await makeIssue(
    db,
    w1,
    w1.teams.ops.id,
    'World shared project private issue',
    { projectId: projects.shared.id },
    'member',
  );
  const sharedPublic = await makeIssue(
    db,
    w1,
    w1.teams.eng.id,
    'World shared project public issue',
    { projectId: projects.shared.id },
    'member',
  );
  const cycles = {
    public: await cycleOf(db, w1, w1.teams.eng, 'World public cycle'),
    private: await cycleOf(db, w1, w1.teams.ops, 'World private cycle'),
    other: await cycleOf(db, w2, w2.teams.eng, 'World other workspace cycle'),
  };

  // A handoff from `member` to `admin`, released (sent two minutes ago, past the 60-second window).
  const sender = await loadClientActor(db.orm, w1.workspaceId, w1.members.member.id, CLIENT);
  if (!sender) throw new Error('setup: no sender');
  const sent = await sendHandoff(
    db.orm,
    sender,
    {
      title: 'World handoff',
      body: 'World handoff body, only for the two of them.',
      recipientIds: [w1.members.admin.id],
    },
    { idempotencyKey: 'mcp-world-handoff', now: () => new Date(Date.now() - 120_000) },
  );
  if (!sent.ok) throw new Error(`setup: sendHandoff refused: ${sent.code}`);
  await db.orm.update(handoff).set({ releasedAt: new Date() }).where(eq(handoff.id, sent.value.id));
  const [handoffRow] = await db.orm.select().from(handoff).where(eq(handoff.id, sent.value.id));
  if (!handoffRow) throw new Error('setup: handoff vanished');

  // One unread notification for each person, about an issue they see, and a read one for `member`.
  const notify = async (
    workspace: WorkspaceFixture,
    recipientId: string,
    issueId: string,
    dedupeKey: string,
    readAt: Date | null = null,
  ): Promise<string> => {
    const [row] = await db.orm
      .insert(notification)
      .values({
        workspaceId: workspace.workspaceId,
        recipientId,
        kind: 'mention',
        actorId: workspace.members.owner.id,
        issueId,
        dedupeKey,
        readAt,
      })
      .returning({ id: notification.id });
    if (!row) throw new Error('setup: notification insert returned no row');
    return row.id;
  };

  const seat: Record<
    PersonKey,
    { workspace: WorkspaceFixture; memberId: string; role: MemberRole }
  > = {
    owner: { workspace: w1, memberId: w1.members.owner.id, role: 'owner' },
    admin: { workspace: w1, memberId: w1.members.admin.id, role: 'admin' },
    member: { workspace: w1, memberId: w1.members.member.id, role: 'member' },
    publicMember: { workspace: w1, memberId: publicMember.id, role: 'member' },
    guest: { workspace: w1, memberId: w1.members.guest.id, role: 'guest' },
    outsider: { workspace: w1, memberId: w1.members.outsider.id, role: 'member' },
    stranger: { workspace: w2, memberId: w2.members.member.id, role: 'member' },
  };
  const people = {} as Record<PersonKey, McpPerson>;
  const notifications = {} as Record<PersonKey, string>;
  for (const key of PEOPLE) {
    const { workspace, memberId, role } = seat[key];
    notifications[key] = await notify(
      workspace,
      memberId,
      key === 'stranger' ? issueOther.id : issuePublic.id,
      `world-${key}`,
    );
    const token = await makePersonalToken(db, workspace, {
      memberId,
      scopes: ['read', 'write', 'handoffs'],
      name: `World ${key}`,
    });
    people[key] = { key, memberId, workspaceId: workspace.workspaceId, role, secret: token.secret };
  }

  const memberRead = await notify(
    w1,
    w1.members.member.id,
    issuePublic.id,
    'world-member-read',
    new Date(),
  );

  return {
    w1,
    w2,
    people,
    teams: { public: w1.teams.eng, private: w1.teams.ops, other: w2.teams.eng },
    issues: {
      public: issuePublic,
      private: issuePrivate,
      other: issueOther,
      ref: {
        public: `${w1.teams.eng.key}-${issuePublic.number}`,
        private: `${w1.teams.ops.key}-${issuePrivate.number}`,
        other: `${w2.teams.eng.key}-${issueOther.number}`,
      },
      sharedPrivate,
      sharedPublic,
    },
    labels: { public: labelPublic, private: labelPrivate, other: labelOther },
    cycles,
    projects,
    views,
    notifications: { ...notifications, memberRead },
    handoff: { id: handoffRow.id, ref: `H-${handoffRow.number}` },
    secrets: [
      'World private issue',
      'World private team view',
      'World view on the private label',
      'World private project',
      'World private cycle',
      'World shared project private issue',
      'world-private-label',
      'World other workspace',
      'world-other-label',
      'World personal view',
      'World handoff',
    ],
  };
}
