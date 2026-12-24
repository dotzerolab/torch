import { randomUUID } from 'node:crypto';
import {
  attachment,
  auditLog,
  comment,
  commentEdit,
  cycle,
  cycleDay,
  document,
  documentRevision,
  emailOutbox,
  event,
  externalRef,
  handoff,
  handoffAttachment,
  handoffCounter,
  handoffRecipient,
  idempotencyKey,
  initiative,
  initiativeProject,
  invite,
  inviteTeam,
  issue,
  issueActivity,
  issueLabel,
  issueLink,
  issueRelation,
  issueSubscriber,
  issueTemplate,
  label,
  loginToken,
  mcpCall,
  mcpGrant,
  member,
  memberToken,
  notification,
  notificationCursor,
  notificationPreference,
  oauthCode,
  project,
  projectMember,
  projectMilestone,
  projectTeam,
  projectUpdate,
  savedView,
  serviceToken,
  session,
  team,
  teamMember,
  workflowState,
  workspace,
} from '@torch/shared/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import type { Db } from '../db.ts';
import {
  addMember,
  createWorkspaceFixture,
  pgErrorCode,
  type WorkspaceFixture,
  withTempDatabase,
} from '../test/fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';
import { runMigrations } from './migrate.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[schema.test] SKIPPED the schema integration tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const TABLES = [
  'attachment',
  'comment',
  'comment_edit',
  'cycle',
  'cycle_day',
  'document',
  'document_revision',
  'email_outbox',
  'embedded_file',
  'event',
  'event_sequence',
  'external_ref',
  'handoff',
  'handoff_attachment',
  'handoff_counter',
  'handoff_recipient',
  'idempotency_key',
  'import_connection',
  'import_item',
  'import_note',
  'import_run',
  'initiative',
  'initiative_project',
  'issue_activity',
  'issue_template',
  'notification',
  'notification_cursor',
  'notification_preference',
  'project',
  'project_member',
  'project_milestone',
  'project_team',
  'project_update',
  'saved_view',
  'workspace',
  'member',
  'team',
  'team_member',
  'workflow_state',
  'issue',
  'issue_label',
  'issue_link',
  'issue_relation',
  'issue_subscriber',
  'label',
  'login_token',
  'mcp_call',
  'mcp_grant',
  'member_token',
  'oauth_code',
  'service_token',
  'session',
  'invite',
  'invite_team',
  'audit_log',
];

describe.skipIf(!databaseUrl)('schema (Postgres)', () => {
  it('migrations apply to an empty database and a second run is a no-op', async () => {
    await withTempDatabase(async (db, url) => {
      const tables = await db.pool.query<{ table_name: string }>(
        "select table_name from information_schema.tables where table_schema = 'public'",
      );
      expect(tables.rows.map((row) => row.table_name).sort()).toEqual([...TABLES].sort());
      const before = await db.pool.query('select id, hash from drizzle.__drizzle_migrations');
      expect(before.rowCount).toBeGreaterThan(0);

      await runMigrations(url);

      const after = await db.pool.query('select id, hash from drizzle.__drizzle_migrations');
      expect(after.rows).toEqual(before.rows);
    });
  });

  it('an issue cannot reference a team of another workspace', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);

      const insertion = db.orm.insert(issue).values({
        workspaceId: a.workspaceId,
        teamId: b.teams.eng.id,
        number: 99,
        title: 'Cross-workspace team',
        stateId: b.states.eng.backlog.id,
        creatorId: a.members.owner.id,
      });

      await expect(insertion.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23503');
    });
  });

  it('an issue cannot use a workflow state of another team', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);

      const insertion = db.orm.insert(issue).values({
        workspaceId: a.workspaceId,
        teamId: a.teams.eng.id,
        number: 99,
        title: 'State of the other team',
        stateId: a.states.ops.backlog.id,
        creatorId: a.members.owner.id,
      });

      await expect(insertion.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23503');
    });
  });

  it('an issue cannot be assigned to a member of another workspace', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);

      const insertion = db.orm.insert(issue).values({
        workspaceId: a.workspaceId,
        teamId: a.teams.eng.id,
        number: 99,
        title: 'Assignee of the other workspace',
        stateId: a.states.eng.backlog.id,
        creatorId: a.members.owner.id,
        assigneeId: b.members.member.id,
      });

      await expect(insertion.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23503');
    });
  });

  it('a member email must be stored lower-case and trimmed', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const base = { workspaceId: a.workspaceId, name: 'Extra', role: 'member' as const };

      const padded = db.orm
        .insert(member)
        .values({ ...base, email: ' padded@example.test ', handle: 'padded' });
      const capitals = db.orm
        .insert(member)
        .values({ ...base, email: 'Capitals@Example.test', handle: 'capitals' });
      const clean = db.orm
        .insert(member)
        .values({ ...base, email: 'clean@example.test', handle: 'clean' });

      await expect(padded.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23514');
      await expect(capitals.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23514');
      await expect(clean.then(() => 'inserted')).resolves.toBe('inserted');
    });
  });

  it('team keys are unique per workspace and reusable across workspaces', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);

      // Both workspaces already hold an ENG team: the key is reusable across workspaces.
      expect(a.teams.eng.key).toBe('ENG');
      expect(b.teams.eng.key).toBe('ENG');
      expect(a.teams.eng.id).not.toBe(b.teams.eng.id);

      const duplicate = db.orm
        .insert(team)
        .values({ workspaceId: a.workspaceId, key: 'ENG', name: 'Engineering again' });

      await expect(duplicate.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23505');
    });
  });

  it('a team key must be 1-7 upper-case letters or digits starting with a letter', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const insertKey = (key: string) =>
        db.orm
          .insert(team)
          .values({ workspaceId: a.workspaceId, key, name: `Team ${key}` })
          .then(() => 'inserted')
          .catch(pgErrorCode);

      await expect(insertKey('eng2')).resolves.toBe('23514');
      await expect(insertKey('1ENG')).resolves.toBe('23514');
      await expect(insertKey('TOOLONG8')).resolves.toBe('23514');
      await expect(insertKey('OK')).resolves.toBe('inserted');
      await expect(insertKey('SEVEN07')).resolves.toBe('inserted');
    });
  });

  it('issue priority must be between 0 and 4 and numbers are unique per team', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const insertIssue = (number: number, priority: number) =>
        db.orm
          .insert(issue)
          .values({
            workspaceId: a.workspaceId,
            teamId: a.teams.eng.id,
            number,
            title: `Issue ${number}`,
            stateId: a.states.eng.backlog.id,
            creatorId: a.members.owner.id,
            priority,
          })
          .then(() => 'inserted')
          .catch(pgErrorCode);

      await expect(insertIssue(10, 5)).resolves.toBe('23514');
      await expect(insertIssue(10, -1)).resolves.toBe('23514');
      await expect(insertIssue(10, 4)).resolves.toBe('inserted');
      // Number 10 is now taken in ENG; the fixture already holds 1..3.
      await expect(insertIssue(10, 0)).resolves.toBe('23505');
      await expect(insertIssue(1, 0)).resolves.toBe('23505');
    });
  });

  it('a session or sign-in token cannot point at a member of another workspace', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);
      const expiresAt = new Date(Date.now() + 60_000);

      const tokenInsertion = db.orm.insert(loginToken).values({
        workspaceId: a.workspaceId,
        memberId: b.members.owner.id,
        tokenHash: 'a'.repeat(64),
        expiresAt,
      });
      const sessionInsertion = db.orm.insert(session).values({
        workspaceId: a.workspaceId,
        memberId: b.members.owner.id,
        tokenHash: 'b'.repeat(64),
        expiresAt,
      });

      await expect(tokenInsertion.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe('23503');
      await expect(sessionInsertion.then(() => 'inserted').catch(pgErrorCode)).resolves.toBe(
        '23503',
      );
    });
  });

  it('deleting a member removes their team memberships, sign-in tokens and sessions', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const guest = a.members.guest;
      const expiresAt = new Date(Date.now() + 60_000);
      await db.orm.insert(loginToken).values({
        workspaceId: a.workspaceId,
        memberId: guest.id,
        tokenHash: 'c'.repeat(64),
        expiresAt,
      });
      await db.orm.insert(session).values({
        workspaceId: a.workspaceId,
        memberId: guest.id,
        tokenHash: 'd'.repeat(64),
        expiresAt,
      });

      await db.orm.delete(member).where(eq(member.id, guest.id));

      const count = async (table: typeof teamMember | typeof loginToken | typeof session) => {
        const rows = await db.orm
          .select({ n: sql<number>`count(*)::int` })
          .from(table)
          .where(eq(table.memberId, guest.id));
        return rows[0]?.n;
      };
      expect(await count(teamMember)).toBe(0);
      expect(await count(loginToken)).toBe(0);
      expect(await count(session)).toBe(0);
    });
  });

  it('createWorkspaceFixture builds two independent workspaces', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm);
      const b = await createWorkspaceFixture(db.orm);

      const idsOf = (f: typeof a) => [
        f.workspaceId,
        ...Object.values(f.members).map((row) => row.id),
        ...Object.values(f.teams).map((row) => row.id),
        ...Object.values(f.states.eng).map((row) => row.id),
        ...Object.values(f.states.ops).map((row) => row.id),
        ...f.issues.eng.map((row) => row.id),
        ...f.issues.ops.map((row) => row.id),
      ];
      const idsA = idsOf(a);
      expect(new Set(idsA).size).toBe(idsA.length);
      expect(idsOf(b).filter((id) => idsA.includes(id))).toEqual([]);

      expect(a.teams.eng.private).toBe(false);
      expect(a.teams.ops.private).toBe(true);
      expect(a.members.guest.role).toBe('guest');
      expect(a.members.outsider.role).toBe('member');
      for (const row of Object.values(a.members)) {
        expect(row.email).toMatch(/^[a-z]+-[a-z0-9]+@example\.test$/);
        expect(row.workspaceId).toBe(a.workspaceId);
      }

      const memberIdsOf = async (teamId: string) => {
        const rows = await db.orm
          .select({ memberId: teamMember.memberId })
          .from(teamMember)
          .where(and(eq(teamMember.teamId, teamId), eq(teamMember.workspaceId, a.workspaceId)));
        return rows.map((row) => row.memberId).sort();
      };
      const sorted = (...ids: string[]) => ids.sort();
      expect(await memberIdsOf(a.teams.eng.id)).toEqual(
        sorted(a.members.owner.id, a.members.admin.id, a.members.member.id, a.members.guest.id),
      );
      expect(await memberIdsOf(a.teams.ops.id)).toEqual(
        sorted(a.members.owner.id, a.members.member.id),
      );

      for (const key of ['eng', 'ops'] as const) {
        expect(a.issues[key]).toHaveLength(3);
        expect(a.issues[key].map((row) => row.number)).toEqual([1, 2, 3]);
        expect(a.teams[key].issueCounter).toBe(3);
        expect(Object.keys(a.states[key]).sort()).toEqual(
          ['backlog', 'canceled', 'completed', 'started', 'triage', 'unstarted'].sort(),
        );
      }

      const slugs = await db.orm.select({ slug: workspace.slug }).from(workspace);
      expect(new Set(slugs.map((row) => row.slug)).size).toBe(2);
    });
  });

  describe('invites and the audit log', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const hash = (n: number) => String(n).padStart(64, '0');
    const inviteRow = (
      workspaceId: string,
      invitedBy: string,
      over: Partial<typeof invite.$inferInsert> = {},
    ): typeof invite.$inferInsert => ({
      workspaceId,
      email: 'invitee@example.test',
      role: 'member',
      tokenHash: hash(1),
      invitedBy,
      expiresAt: new Date(Date.now() + 7 * DAY),
      ...over,
    });

    it('an invite email must be stored lower-case and trimmed', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const insertEmail = (email: string) =>
          db.orm
            .insert(invite)
            .values(inviteRow(a.workspaceId, a.members.owner.id, { email }))
            .then(() => 'inserted')
            .catch(pgErrorCode);

        await expect(insertEmail(' padded@example.test ')).resolves.toBe('23514');
        await expect(insertEmail('Capitals@Example.test')).resolves.toBe('23514');
        await expect(insertEmail('clean@example.test')).resolves.toBe('inserted');
      });
    });

    it('one pending invite per email per workspace; a revoked or accepted one does not block a new one', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const owner = a.members.owner.id;
        const insertInvite = (n: number, workspace = a) =>
          db.orm
            .insert(invite)
            .values(
              inviteRow(workspace.workspaceId, workspace.members.owner.id, { tokenHash: hash(n) }),
            )
            .returning({ id: invite.id })
            .then((rows) => rows[0]?.id ?? 'no row')
            .catch((error) => pgErrorCode(error) ?? 'unknown error');

        const first = await insertInvite(1);
        expect(first).toMatch(/^[0-9a-f-]{36}$/);
        // Same email, still pending: refused.
        await expect(insertInvite(2)).resolves.toBe('23505');
        // The same email in another workspace is a different invite.
        await expect(insertInvite(3, b)).resolves.toMatch(/^[0-9a-f-]{36}$/);

        // Revoked: a new invite for the same email is allowed again.
        await db.orm.update(invite).set({ revokedAt: new Date() }).where(eq(invite.id, first));
        const second = await insertInvite(4);
        expect(second).toMatch(/^[0-9a-f-]{36}$/);
        await expect(insertInvite(5)).resolves.toBe('23505');

        // Accepted: same.
        await db.orm
          .update(invite)
          .set({ acceptedAt: new Date(), acceptedMemberId: owner })
          .where(eq(invite.id, second));
        await expect(insertInvite(6)).resolves.toMatch(/^[0-9a-f-]{36}$/);
      });
    });

    it('an invite cannot name an inviter or an accepted member of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const attempt = (
          over: Partial<typeof invite.$inferInsert>,
          invitedBy = a.members.owner.id,
        ) =>
          db.orm
            .insert(invite)
            .values(inviteRow(a.workspaceId, invitedBy, over))
            .then(() => 'inserted')
            .catch(pgErrorCode);

        await expect(attempt({}, b.members.owner.id)).resolves.toBe('23503');
        await expect(
          attempt({ acceptedAt: new Date(), acceptedMemberId: b.members.owner.id }),
        ).resolves.toBe('23503');
        await expect(
          attempt({ acceptedAt: new Date(), acceptedMemberId: a.members.member.id }),
        ).resolves.toBe('inserted');
      });
    });

    it('an invite_team row cannot point at a team of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [created] = await db.orm
          .insert(invite)
          .values(inviteRow(a.workspaceId, a.members.owner.id))
          .returning();
        if (!created) throw new Error('invite insert returned no row');
        const link = (workspaceId: string, teamId: string, inviteId = created.id) =>
          db.orm
            .insert(inviteTeam)
            .values({ workspaceId, inviteId, teamId })
            .then(() => 'inserted')
            .catch(pgErrorCode);

        await expect(link(a.workspaceId, b.teams.eng.id)).resolves.toBe('23503');
        // The invite itself belongs to workspace A: naming workspace B for the row does not work either.
        await expect(link(b.workspaceId, b.teams.eng.id)).resolves.toBe('23503');
        await expect(link(a.workspaceId, a.teams.eng.id)).resolves.toBe('inserted');
        // One team once per invite.
        await expect(link(a.workspaceId, a.teams.eng.id)).resolves.toBe('23505');
      });
    });

    it('deleting an invite removes its team links', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [created] = await db.orm
          .insert(invite)
          .values(inviteRow(a.workspaceId, a.members.owner.id))
          .returning();
        if (!created) throw new Error('invite insert returned no row');
        await db.orm
          .insert(inviteTeam)
          .values({ workspaceId: a.workspaceId, inviteId: created.id, teamId: a.teams.eng.id });

        await db.orm.delete(invite).where(eq(invite.id, created.id));

        const rows = await db.orm
          .select()
          .from(inviteTeam)
          .where(eq(inviteTeam.inviteId, created.id));
        expect(rows).toEqual([]);
      });
    });

    it('an audit row cannot name an actor of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const record = (actorMemberId: string | null, workspaceId = a.workspaceId) =>
          db.orm
            .insert(auditLog)
            .values({
              workspaceId,
              actorMemberId,
              action: 'member.role_changed',
              targetType: 'member',
              targetId: a.members.member.id,
            })
            .then(() => 'inserted')
            .catch(pgErrorCode);

        await expect(record(b.members.owner.id)).resolves.toBe('23503');
        await expect(record(a.members.owner.id)).resolves.toBe('inserted');
        // A system action has no actor; the workspace must still exist.
        await expect(record(null)).resolves.toBe('inserted');
        await expect(record(null, '00000000-0000-4000-8000-0000000000ff')).resolves.toBe('23503');
      });
    });

    it('audit metadata defaults to an empty object and rows read back newest first through the index key', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        await db.orm.insert(auditLog).values({
          workspaceId: a.workspaceId,
          actorMemberId: a.members.owner.id,
          action: 'team.created',
          targetType: 'team',
        });

        const [row] = await db.orm
          .select()
          .from(auditLog)
          .where(eq(auditLog.workspaceId, a.workspaceId));

        expect(row?.metadata).toEqual({});
        expect(row?.targetId).toBeNull();
        const indexes = await db.pool.query<{ indexname: string }>(
          "select indexname from pg_indexes where tablename = 'audit_log'",
        );
        expect(indexes.rows.map((r) => r.indexname)).toContain('audit_log_workspace_created_idx');
      });
    });
  });

  describe('issue fields, labels, relations, subscribers and links', () => {
    const outcome = (insertion: PromiseLike<unknown>) =>
      Promise.resolve(insertion)
        .then(() => 'inserted')
        .catch((error) => pgErrorCode(error) ?? 'unknown error');
    const issueBase = (f: WorkspaceFixture, number: number) => ({
      workspaceId: f.workspaceId,
      teamId: f.teams.eng.id,
      number,
      title: `Issue ${number}`,
      stateId: f.states.eng.backlog.id,
      creatorId: f.members.owner.id,
    });
    const firstIssue = (f: WorkspaceFixture) => {
      const row = f.issues.eng[0];
      if (!row) throw new Error('fixture has no ENG issue');
      return row;
    };

    it('the new issue columns have defaults and the estimate stays within 0..64', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [row] = await db.orm.insert(issue).values(issueBase(a, 10)).returning();
        expect(row?.estimate).toBeNull();
        expect(row?.dueDate).toBeNull();
        expect(row?.parentId).toBeNull();
        expect(row?.sortOrder).toBe(0);
        expect(row?.startedAt).toBeNull();
        expect(row?.completedAt).toBeNull();
        expect(row?.canceledAt).toBeNull();

        const withEstimate = (number: number, estimate: number) =>
          outcome(db.orm.insert(issue).values({ ...issueBase(a, number), estimate }));
        await expect(withEstimate(11, -1)).resolves.toBe('23514');
        await expect(withEstimate(12, 65)).resolves.toBe('23514');
        await expect(withEstimate(13, 0)).resolves.toBe('inserted');
        await expect(withEstimate(14, 64)).resolves.toBe('inserted');
      });
    });

    it('an issue cannot be its own parent, and a parent must be in the same workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const ownId = '00000000-0000-4000-8000-000000000001';

        await expect(
          outcome(db.orm.insert(issue).values({ ...issueBase(a, 10), id: ownId, parentId: ownId })),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(issue).values({ ...issueBase(a, 11), parentId: firstIssue(b).id })),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issue).values({ ...issueBase(a, 12), parentId: firstIssue(a).id })),
        ).resolves.toBe('inserted');
      });
    });

    it('a label cannot point at a team or a group of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [groupB] = await db.orm
          .insert(label)
          .values({ workspaceId: b.workspaceId, name: 'Group', color: '#112233', isGroup: true })
          .returning();
        if (!groupB) throw new Error('label insert returned no row');
        const base = { workspaceId: a.workspaceId, color: '#112233' };

        await expect(
          outcome(
            db.orm.insert(label).values({ ...base, name: 'Other team', teamId: b.teams.eng.id }),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(
            db.orm.insert(label).values({ ...base, name: 'Other group', parentId: groupB.id }),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(label).values({ ...base, name: 'Workspace label' })),
        ).resolves.toBe('inserted');
      });
    });

    it('label names are unique per scope, case-insensitively, until archived', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const add = (name: string, teamId: string | null) =>
          outcome(
            db.orm
              .insert(label)
              .values({ workspaceId: a.workspaceId, teamId, name, color: '#aabbcc' }),
          );

        await expect(add('Bug', a.teams.eng.id)).resolves.toBe('inserted');
        await expect(add('bug', a.teams.eng.id)).resolves.toBe('23505');
        await expect(add('BUG', a.teams.eng.id)).resolves.toBe('23505');
        // Another team, and the workspace level, are other scopes.
        await expect(add('Bug', a.teams.ops.id)).resolves.toBe('inserted');
        await expect(add('Bug', null)).resolves.toBe('inserted');
        // Workspace-level labels have no team: the nil-uuid scope still makes the name unique.
        await expect(add('bUg', null)).resolves.toBe('23505');

        await db.orm
          .update(label)
          .set({ archivedAt: new Date() })
          .where(and(eq(label.workspaceId, a.workspaceId), eq(label.teamId, a.teams.eng.id)));
        await expect(add('bug', a.teams.eng.id)).resolves.toBe('inserted');
      });
    });

    it('workflow state names are unique per team, case-insensitively, until archived', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const add = (name: string, teamId: string) =>
          outcome(
            db.orm
              .insert(workflowState)
              .values({ workspaceId: a.workspaceId, teamId, name, type: 'started', position: 9 }),
          );

        await expect(add('Review', a.teams.eng.id)).resolves.toBe('inserted');
        await expect(add('review', a.teams.eng.id)).resolves.toBe('23505');
        await expect(add('Review', a.teams.ops.id)).resolves.toBe('inserted');

        await db.orm
          .update(workflowState)
          .set({ archivedAt: new Date() })
          .where(and(eq(workflowState.teamId, a.teams.eng.id), eq(workflowState.name, 'Review')));
        await expect(add('review', a.teams.eng.id)).resolves.toBe('inserted');
      });
    });

    it('issue_label rows cannot cross workspaces or teams, and one label sits on an issue once', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const labelRow = async (f: WorkspaceFixture, name: string) => {
          const [row] = await db.orm
            .insert(label)
            .values({ workspaceId: f.workspaceId, name, color: '#112233' })
            .returning();
          if (!row) throw new Error('label insert returned no row');
          return row;
        };
        const labelA = await labelRow(a, 'A');
        const labelB = await labelRow(b, 'B');
        const issueA = firstIssue(a);
        const row = (over: Partial<typeof issueLabel.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: issueA.id,
          labelId: labelA.id,
          ...over,
        });

        await expect(
          outcome(db.orm.insert(issueLabel).values(row({ issueId: firstIssue(b).id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueLabel).values(row({ labelId: labelB.id }))),
        ).resolves.toBe('23503');
        // team_id must be the issue's team.
        await expect(
          outcome(db.orm.insert(issueLabel).values(row({ teamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(issueLabel).values(row({})))).resolves.toBe('inserted');
        await expect(outcome(db.orm.insert(issueLabel).values(row({})))).resolves.toBe('23505');
      });
    });

    it('issue_relation rows cannot cross workspaces, name one issue twice or repeat', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [first, second] = a.issues.eng;
        if (!first || !second) throw new Error('fixture needs two ENG issues');
        const row = (over: Partial<typeof issueRelation.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: first.id,
          relatedTeamId: a.teams.eng.id,
          relatedIssueId: second.id,
          type: 'blocks' as const,
          createdBy: a.members.owner.id,
          ...over,
        });

        await expect(
          outcome(db.orm.insert(issueRelation).values(row({ issueId: firstIssue(b).id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(
            db.orm
              .insert(issueRelation)
              .values(row({ relatedIssueId: firstIssue(b).id, relatedTeamId: b.teams.eng.id })),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueRelation).values(row({ createdBy: b.members.owner.id }))),
        ).resolves.toBe('23503');
        // related_team_id must be the related issue's team.
        await expect(
          outcome(db.orm.insert(issueRelation).values(row({ relatedTeamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueRelation).values(row({ relatedIssueId: first.id }))),
        ).resolves.toBe('23514');
        await expect(outcome(db.orm.insert(issueRelation).values(row({})))).resolves.toBe(
          'inserted',
        );
        await expect(outcome(db.orm.insert(issueRelation).values(row({})))).resolves.toBe('23505');
        // Another type between the same pair is a different relation.
        await expect(
          outcome(db.orm.insert(issueRelation).values(row({ type: 'related' }))),
        ).resolves.toBe('inserted');
      });
    });

    it('issue_subscriber rows cannot cross workspaces and are unique per issue and member', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const row = (over: Partial<typeof issueSubscriber.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: firstIssue(a).id,
          memberId: a.members.member.id,
          ...over,
        });

        await expect(
          outcome(db.orm.insert(issueSubscriber).values(row({ issueId: firstIssue(b).id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueSubscriber).values(row({ memberId: b.members.member.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueSubscriber).values(row({ teamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(issueSubscriber).values(row({})))).resolves.toBe(
          'inserted',
        );
        await expect(outcome(db.orm.insert(issueSubscriber).values(row({})))).resolves.toBe(
          '23505',
        );
      });
    });

    it('issue_link rows cannot cross workspaces and accept only http and https URLs', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const row = (over: Partial<typeof issueLink.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: firstIssue(a).id,
          url: 'https://example.test/page',
          createdBy: a.members.owner.id,
          ...over,
        });

        await expect(
          outcome(db.orm.insert(issueLink).values(row({ issueId: firstIssue(b).id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueLink).values(row({ createdBy: b.members.owner.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueLink).values(row({ teamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueLink).values(row({ url: 'javascript:alert(1)' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(issueLink).values(row({ url: 'data:text/html,x' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(issueLink).values(row({ url: 'ftp://example.test/x' }))),
        ).resolves.toBe('23514');
        await expect(outcome(db.orm.insert(issueLink).values(row({})))).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm
              .insert(issueLink)
              .values(row({ url: 'http://example.test/plain', title: 'Plain' })),
          ),
        ).resolves.toBe('inserted');
      });
    });

    it('deleting an issue removes its labels, relations, subscribers and links', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [first, second] = a.issues.eng;
        if (!first || !second) throw new Error('fixture needs two ENG issues');
        const [tag] = await db.orm
          .insert(label)
          .values({ workspaceId: a.workspaceId, name: 'Tag', color: '#112233' })
          .returning();
        if (!tag) throw new Error('label insert returned no row');
        const where = { workspaceId: a.workspaceId, teamId: a.teams.eng.id };
        await db.orm.insert(issueLabel).values({ ...where, issueId: first.id, labelId: tag.id });
        await db.orm
          .insert(issueSubscriber)
          .values({ ...where, issueId: first.id, memberId: a.members.member.id });
        await db.orm.insert(issueLink).values({
          ...where,
          issueId: first.id,
          url: 'https://example.test/x',
          createdBy: a.members.owner.id,
        });
        await db.orm.insert(issueRelation).values({
          ...where,
          issueId: second.id,
          relatedTeamId: a.teams.eng.id,
          relatedIssueId: first.id,
          type: 'blocks',
          createdBy: a.members.owner.id,
        });

        await db.orm.delete(issue).where(eq(issue.id, first.id));

        const count = async (table: string) =>
          (await db.pool.query(`select count(*)::int as n from ${table}`)).rows[0]?.n;
        expect(await count('issue_label')).toBe(0);
        expect(await count('issue_subscriber')).toBe(0);
        expect(await count('issue_link')).toBe(0);
        expect(await count('issue_relation')).toBe(0);
        // The label itself stays.
        expect(await count('label')).toBe(1);
      });
    });
  });

  describe('activity, events, external references, idempotency keys, views and templates', () => {
    const outcome = (insertion: PromiseLike<unknown>) =>
      Promise.resolve(insertion)
        .then(() => 'inserted')
        .catch((error) => pgErrorCode(error) ?? 'unknown error');
    const firstIssue = (f: WorkspaceFixture) => {
      const row = f.issues.eng[0];
      if (!row) throw new Error('fixture has no ENG issue');
      return row;
    };
    const indexNames = async (
      db: { pool: { query: (sql: string) => Promise<{ rows: { indexname: string }[] }> } },
      table: string,
    ) =>
      (
        await db.pool.query(`select indexname from pg_indexes where tablename = '${table}'`)
      ).rows.map((row) => row.indexname);

    it('issue_activity cannot cross workspaces or teams, takes a known client only and reads by issue and time', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const row = (over: Partial<typeof issueActivity.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: firstIssue(a).id,
          actorId: a.members.owner.id,
          client: 'web' as const,
          type: 'issue.field_changed',
          field: 'title',
          fromValue: 'Old',
          toValue: 'New',
          ...over,
        });

        await expect(
          outcome(db.orm.insert(issueActivity).values(row({ issueId: firstIssue(b).id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueActivity).values(row({ actorId: b.members.owner.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueActivity).values(row({ teamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(issueActivity).values(row({ client: 'bot' as 'web' }))),
        ).resolves.toBe('22P02');
        for (const client of ['web', 'api', 'mcp', 'import', 'system'] as const) {
          await expect(outcome(db.orm.insert(issueActivity).values(row({ client })))).resolves.toBe(
            'inserted',
          );
        }
        // A system change has no actor and no field values (a description change stores no text).
        const [system] = await db.orm
          .insert(issueActivity)
          .values(
            row({ actorId: null, field: 'description', fromValue: undefined, toValue: undefined }),
          )
          .returning();
        expect(system?.actorId).toBeNull();
        expect(system?.fromValue).toBeNull();
        expect(system?.toValue).toBeNull();
        expect(await indexNames(db, 'issue_activity')).toContain(
          'issue_activity_issue_created_idx',
        );
      });
    });

    it('event rows cannot cross workspaces, may have no team or actor, and read by workspace and time', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const row = (over: Partial<typeof event.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          type: 'issue.created',
          version: 1,
          actorId: a.members.owner.id,
          client: 'web' as const,
          subjectType: 'issue',
          subjectId: firstIssue(a).id,
          data: { identifier: 'ENG-1' },
          ...over,
        });

        await expect(
          outcome(db.orm.insert(event).values(row({ teamId: b.teams.eng.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(event).values(row({ actorId: b.members.owner.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(
            db.orm
              .insert(event)
              .values(row({ workspaceId: '00000000-0000-4000-8000-0000000000ff' })),
          ),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(event).values(row({})))).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm.insert(event).values(row({ teamId: null, actorId: null, client: 'system' })),
          ),
        ).resolves.toBe('inserted');
        const [stored] = await db.orm
          .select()
          .from(event)
          .where(eq(event.workspaceId, a.workspaceId))
          .limit(1);
        expect(stored?.occurredAt).toBeInstanceOf(Date);
        expect(await indexNames(db, 'event')).toContain('event_workspace_occurred_idx');
      });
    });

    it('an external reference is unique per source and id in a workspace, and one per subject and source', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [first, second] = a.issues.eng;
        if (!first || !second) throw new Error('fixture needs two ENG issues');
        const row = (over: Partial<typeof externalRef.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          subjectType: 'issue',
          subjectId: first.id,
          source: 'tracker',
          externalId: 'REQ-1',
          ...over,
        });

        await expect(outcome(db.orm.insert(externalRef).values(row({})))).resolves.toBe('inserted');
        // Same source and id on another subject: the id is taken.
        await expect(
          outcome(db.orm.insert(externalRef).values(row({ subjectId: second.id }))),
        ).resolves.toBe('23505');
        // Same subject, same source, another id: a subject has one reference per source.
        await expect(
          outcome(db.orm.insert(externalRef).values(row({ externalId: 'REQ-2' }))),
        ).resolves.toBe('23505');
        // Same subject, another source: fine. Same source and id in another workspace: fine.
        await expect(
          outcome(
            db.orm.insert(externalRef).values(row({ source: 'other-system', externalId: 'REQ-2' })),
          ),
        ).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm
              .insert(externalRef)
              .values(row({ workspaceId: b.workspaceId, subjectId: firstIssue(b).id })),
          ),
        ).resolves.toBe('inserted');
      });
    });

    it('an external reference source is lower-case, 1-64 characters, and a stored url is http or https', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [first, second, third] = a.issues.eng;
        if (!first || !second || !third) throw new Error('fixture needs three ENG issues');
        const withSource = (subjectId: string, source: string, url?: string) =>
          outcome(
            db.orm.insert(externalRef).values({
              workspaceId: a.workspaceId,
              subjectType: 'issue',
              subjectId,
              source,
              externalId: `id-${source.length}`,
              url,
            }),
          );

        await expect(withSource(first.id, 'Upper')).resolves.toBe('23514');
        await expect(withSource(first.id, '-leading')).resolves.toBe('23514');
        await expect(withSource(first.id, 'has space')).resolves.toBe('23514');
        await expect(withSource(first.id, '')).resolves.toBe('23514');
        await expect(withSource(first.id, 'a'.repeat(65))).resolves.toBe('23514');
        await expect(withSource(first.id, 'a'.repeat(64))).resolves.toBe('inserted');
        await expect(withSource(second.id, 'dash.under_score-9')).resolves.toBe('inserted');
        await expect(withSource(third.id, 'with-url', 'javascript:alert(1)')).resolves.toBe(
          '23514',
        );
        await expect(withSource(third.id, 'with-url', 'https://example.test/r/1')).resolves.toBe(
          'inserted',
        );
      });
    });

    it('an idempotency key is unique per workspace, actor and key, 1-128 characters, with a known actor', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const row = (over: Partial<typeof idempotencyKey.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          actorId: a.members.owner.id,
          key: 'key-1',
          requestHash: 'h'.repeat(64),
          status: 201,
          response: { issue: { id: 'x' } },
          ...over,
        });

        await expect(outcome(db.orm.insert(idempotencyKey).values(row({})))).resolves.toBe(
          'inserted',
        );
        await expect(outcome(db.orm.insert(idempotencyKey).values(row({})))).resolves.toBe('23505');
        await expect(
          outcome(db.orm.insert(idempotencyKey).values(row({ actorId: a.members.admin.id }))),
        ).resolves.toBe('inserted');
        await expect(
          outcome(db.orm.insert(idempotencyKey).values(row({ actorId: b.members.owner.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(idempotencyKey).values(row({ key: '' })))).resolves.toBe(
          '23514',
        );
        await expect(
          outcome(db.orm.insert(idempotencyKey).values(row({ key: 'k'.repeat(129) }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(idempotencyKey).values(row({ key: 'k'.repeat(128) }))),
        ).resolves.toBe('inserted');
      });
    });

    it('saved views and issue templates follow their workspace and team, and need no team or owner', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const view = (over: Partial<typeof savedView.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          name: 'My view',
          ...over,
        });
        const template = (over: Partial<typeof issueTemplate.$inferInsert>) => ({
          workspaceId: a.workspaceId,
          name: 'Bug report',
          ...over,
        });

        await expect(
          outcome(db.orm.insert(savedView).values(view({ teamId: b.teams.eng.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(savedView).values(view({ ownerId: b.members.owner.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(savedView).values(view({})))).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm
              .insert(savedView)
              .values(view({ teamId: a.teams.eng.id, ownerId: a.members.owner.id, shared: true })),
          ),
        ).resolves.toBe('inserted');
        await expect(
          outcome(db.orm.insert(issueTemplate).values(template({ teamId: b.teams.eng.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(issueTemplate).values(template({})))).resolves.toBe(
          'inserted',
        );

        const [stored] = await db.orm
          .select()
          .from(savedView)
          .where(eq(savedView.name, 'My view'))
          .limit(1);
        expect(stored?.filters).toEqual({});
        expect(stored?.display).toEqual({});
        expect(stored?.shared).toBe(false);
        const [tpl] = await db.orm.select().from(issueTemplate).limit(1);
        expect(tpl?.fields).toEqual({});
      });
    });
  });

  describe('service accounts and service tokens', () => {
    const SECRET_HASH = (n: number) => String(n).padStart(64, 'a');
    const serviceRow = (
      workspaceId: string,
      over: Partial<typeof member.$inferInsert> = {},
    ): typeof member.$inferInsert => {
      const id = randomUUID();
      return {
        id,
        workspaceId,
        email: `${id}@service.invalid`,
        name: 'Importer',
        handle: `svc-${id.slice(0, 8)}`,
        role: 'guest',
        kind: 'service',
        ...over,
      };
    };
    const outcome = (insertion: PromiseLike<unknown>) =>
      Promise.resolve(insertion)
        .then(() => 'inserted')
        .catch(pgErrorCode);

    it('a member is a person unless it says otherwise, and a person is unaffected by the service rules', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);

        expect(a.members.owner.kind).toBe('person');
        await expect(
          outcome(
            db.orm.insert(member).values({
              workspaceId: a.workspaceId,
              email: 'admin2@example.test',
              name: 'Second admin',
              handle: 'admin2',
              role: 'admin',
            }),
          ),
        ).resolves.toBe('inserted');
      });
    });

    it('a service member must be a guest', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);

        for (const role of ['owner', 'admin', 'member'] as const) {
          await expect(
            outcome(db.orm.insert(member).values(serviceRow(a.workspaceId, { role }))),
          ).resolves.toBe('23514');
        }
        await expect(
          outcome(db.orm.insert(member).values(serviceRow(a.workspaceId))),
        ).resolves.toBe('inserted');
      });
    });

    it('a service member must carry the reserved email', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);

        await expect(
          outcome(
            db.orm
              .insert(member)
              .values(serviceRow(a.workspaceId, { email: 'importer@example.test' })),
          ),
        ).resolves.toBe('23514');
      });
    });

    it('a service member cannot be promoted or renamed to a real address afterwards', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const row = serviceRow(a.workspaceId);
        await db.orm.insert(member).values(row);

        await expect(
          outcome(
            db.orm
              .update(member)
              .set({ role: 'admin' })
              .where(eq(member.id, row.id as string)),
          ),
        ).resolves.toBe('23514');
        await expect(
          outcome(
            db.orm
              .update(member)
              .set({ email: 'importer@example.test' })
              .where(eq(member.id, row.id as string)),
          ),
        ).resolves.toBe('23514');
      });
    });

    const tokenRow = (
      workspaceId: string,
      memberId: string,
      over: Partial<typeof serviceToken.$inferInsert> = {},
    ): typeof serviceToken.$inferInsert => ({
      workspaceId,
      memberId,
      name: 'Production importer',
      prefix: 'trch_AbCdEfG',
      tokenHash: SECRET_HASH(1),
      ...over,
    });

    it('a token stores defaults: 300 requests per minute, never used, not revoked, no creator', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [account] = await db.orm
          .insert(member)
          .values(serviceRow(a.workspaceId))
          .returning({ id: member.id });

        const [stored] = await db.orm
          .insert(serviceToken)
          .values(tokenRow(a.workspaceId, account?.id as string))
          .returning();

        expect(stored?.rateLimitPerMinute).toBe(300);
        expect(stored?.lastUsedAt).toBeNull();
        expect(stored?.revokedAt).toBeNull();
        expect(stored?.createdBy).toBeNull();
        expect(stored?.createdAt).toBeInstanceOf(Date);
      });
    });

    it('token_hash is unique across the whole table', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [accountA] = await db.orm
          .insert(member)
          .values(serviceRow(a.workspaceId))
          .returning({ id: member.id });
        const [accountB] = await db.orm
          .insert(member)
          .values(serviceRow(b.workspaceId))
          .returning({ id: member.id });
        await db.orm.insert(serviceToken).values(tokenRow(a.workspaceId, accountA?.id as string));

        await expect(
          outcome(
            db.orm.insert(serviceToken).values(tokenRow(a.workspaceId, accountA?.id as string)),
          ),
        ).resolves.toBe('23505');
        await expect(
          outcome(
            db.orm.insert(serviceToken).values(tokenRow(b.workspaceId, accountB?.id as string)),
          ),
        ).resolves.toBe('23505');
      });
    });

    it('the per-token rate limit is 1 to 6000 requests per minute', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [account] = await db.orm
          .insert(member)
          .values(serviceRow(a.workspaceId))
          .returning({ id: member.id });
        const insertLimit = (limit: number, n: number) =>
          outcome(
            db.orm.insert(serviceToken).values(
              tokenRow(a.workspaceId, account?.id as string, {
                rateLimitPerMinute: limit,
                tokenHash: SECRET_HASH(n),
              }),
            ),
          );

        await expect(insertLimit(0, 1)).resolves.toBe('23514');
        await expect(insertLimit(-5, 2)).resolves.toBe('23514');
        await expect(insertLimit(6001, 3)).resolves.toBe('23514');
        await expect(insertLimit(1, 4)).resolves.toBe('inserted');
        await expect(insertLimit(6000, 5)).resolves.toBe('inserted');
      });
    });

    it('a token name is 1 to 80 characters', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [account] = await db.orm
          .insert(member)
          .values(serviceRow(a.workspaceId))
          .returning({ id: member.id });
        const insertName = (name: string, n: number) =>
          outcome(
            db.orm.insert(serviceToken).values(
              tokenRow(a.workspaceId, account?.id as string, {
                name,
                tokenHash: SECRET_HASH(n),
              }),
            ),
          );

        await expect(insertName('', 1)).resolves.toBe('23514');
        await expect(insertName('x'.repeat(81), 2)).resolves.toBe('23514');
        await expect(insertName('x'.repeat(80), 3)).resolves.toBe('inserted');
      });
    });

    it('a token cannot name a member of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [accountB] = await db.orm
          .insert(member)
          .values(serviceRow(b.workspaceId))
          .returning({ id: member.id });

        await expect(
          outcome(
            db.orm.insert(serviceToken).values(tokenRow(a.workspaceId, accountB?.id as string)),
          ),
        ).resolves.toBe('23503');
      });
    });

    it('a token cannot be created by a member of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const [account] = await db.orm
          .insert(member)
          .values(serviceRow(a.workspaceId))
          .returning({ id: member.id });

        await expect(
          outcome(
            db.orm.insert(serviceToken).values(
              tokenRow(a.workspaceId, account?.id as string, {
                createdBy: b.members.owner.id,
              }),
            ),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(
            db.orm.insert(serviceToken).values(
              tokenRow(a.workspaceId, account?.id as string, {
                createdBy: a.members.owner.id,
                tokenHash: SECRET_HASH(2),
              }),
            ),
          ),
        ).resolves.toBe('inserted');
      });
    });
  });

  describe('mcp access tables', () => {
    const outcome = (insertion: PromiseLike<unknown>) =>
      Promise.resolve(insertion)
        .then(() => 'inserted')
        .catch((error) => pgErrorCode(error) ?? 'unknown error');
    const HASH = (n: number) => String(n).padStart(64, 'b');
    const inFuture = (days = 30) => new Date(Date.now() + days * 86_400_000);
    const grantRow = (
      f: WorkspaceFixture,
      over: Partial<typeof mcpGrant.$inferInsert> = {},
    ): typeof mcpGrant.$inferInsert => ({
      workspaceId: f.workspaceId,
      memberId: f.members.member.id,
      clientId: 'https://client.example.test/metadata.json',
      clientKind: 'cimd',
      clientName: 'Example client',
      redirectHost: 'client.example.test',
      scopes: ['read', 'write'],
      expiresAt: inFuture(365),
      ...over,
    });
    const tokenRow = (
      f: WorkspaceFixture,
      over: Partial<typeof memberToken.$inferInsert> = {},
    ): typeof memberToken.$inferInsert => ({
      workspaceId: f.workspaceId,
      memberId: f.members.member.id,
      kind: 'personal',
      name: 'Laptop script',
      prefix: 'trchp_AbCdE',
      tokenHash: HASH(1),
      scopes: ['read'],
      expiresAt: inFuture(),
      ...over,
    });
    const insertGrant = async (db: Db, f: WorkspaceFixture) => {
      const [grant] = await db.orm.insert(mcpGrant).values(grantRow(f)).returning();
      if (!grant) throw new Error('grant insert returned no row');
      return grant;
    };
    const codeRow = (
      f: WorkspaceFixture,
      over: Partial<typeof oauthCode.$inferInsert> = {},
    ): typeof oauthCode.$inferInsert => ({
      codeHash: HASH(9),
      workspaceId: f.workspaceId,
      memberId: f.members.member.id,
      clientId: 'https://client.example.test/metadata.json',
      clientKind: 'cimd',
      clientName: 'Example client',
      redirectUri: 'https://client.example.test/callback',
      codeChallenge: 'c'.repeat(43),
      scopes: ['read'],
      resource: 'https://torch.example.test/mcp',
      expiresAt: inFuture(0.0007),
      ...over,
    });

    it('a personal token needs a name and no grant', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const grant = await insertGrant(db, a);

        await expect(outcome(db.orm.insert(memberToken).values(tokenRow(a)))).resolves.toBe(
          'inserted',
        );
        await expect(
          outcome(
            db.orm.insert(memberToken).values(tokenRow(a, { tokenHash: HASH(2), name: null })),
          ),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(memberToken).values(tokenRow(a, { tokenHash: HASH(3), name: '' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { tokenHash: HASH(4), name: 'x'.repeat(81) })),
          ),
        ).resolves.toBe('23514');
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { tokenHash: HASH(5), name: 'x'.repeat(80) })),
          ),
        ).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { tokenHash: HASH(6), grantId: grant.id })),
          ),
        ).resolves.toBe('23514');
      });
    });

    it('an oauth token needs a grant', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const grant = await insertGrant(db, a);
        const oauth = (over: Partial<typeof memberToken.$inferInsert>) =>
          tokenRow(a, { kind: 'oauth', name: null, prefix: 'trcha_AbCdE', ...over });

        await expect(
          outcome(db.orm.insert(memberToken).values(oauth({ tokenHash: HASH(1) }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(
            db.orm.insert(memberToken).values(oauth({ tokenHash: HASH(2), grantId: grant.id })),
          ),
        ).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(oauth({ tokenHash: HASH(3), grantId: grant.id, kind: 'other' as 'oauth' })),
          ),
        ).resolves.toBe('23514');
      });
    });

    it('a grant of another workspace is refused for a token', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const grantOfB = await insertGrant(db, b);

        await expect(
          outcome(
            db.orm.insert(memberToken).values(
              tokenRow(a, {
                kind: 'oauth',
                name: null,
                tokenHash: HASH(1),
                grantId: grantOfB.id,
              }),
            ),
          ),
        ).resolves.toBe('23503');
      });
    });

    it('scopes outside the four are refused', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const token = (n: number, scopes: string[]) =>
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { tokenHash: HASH(n), scopes: scopes as ('read' | 'write')[] })),
          );
        const grant = (scopes: string[]) =>
          outcome(db.orm.insert(mcpGrant).values(grantRow(a, { scopes: scopes as 'read'[] })));
        const code = (n: number, scopes: string[]) =>
          outcome(
            db.orm
              .insert(oauthCode)
              .values(codeRow(a, { codeHash: HASH(n), scopes: scopes as 'read'[] })),
          );

        await expect(token(1, ['read', 'delete'])).resolves.toBe('23514');
        await expect(token(2, [])).resolves.toBe('23514');
        await expect(token(3, ['read', 'write', 'handoffs', 'admin', 'read'])).resolves.toBe(
          '23514',
        );
        await expect(token(4, ['read', 'write', 'handoffs', 'admin'])).resolves.toBe('inserted');
        await expect(grant(['read', 'delete'])).resolves.toBe('23514');
        await expect(grant([])).resolves.toBe('23514');
        await expect(grant(['handoffs'])).resolves.toBe('inserted');
        await expect(code(5, ['Read'])).resolves.toBe('23514');
        await expect(code(6, [])).resolves.toBe('23514');
      });
    });

    it('token hashes are unique', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        await db.orm.insert(memberToken).values(tokenRow(a));

        await expect(outcome(db.orm.insert(memberToken).values(tokenRow(a)))).resolves.toBe(
          '23505',
        );
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(b, { memberId: b.members.member.id, name: 'Other' })),
          ),
        ).resolves.toBe('23505');
      });
    });

    it('a token has defaults, a 1 to 6000 rate limit and an expiry after its creation', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const [stored] = await db.orm.insert(memberToken).values(tokenRow(a)).returning();
        expect(stored?.rateLimitPerMinute).toBe(120);
        expect(stored?.lastUsedAt).toBeNull();
        expect(stored?.revokedAt).toBeNull();
        expect(stored?.createdBy).toBeNull();
        expect(stored?.grantId).toBeNull();

        const limit = (n: number, rateLimitPerMinute: number) =>
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { tokenHash: HASH(n), rateLimitPerMinute })),
          );
        await expect(limit(2, 0)).resolves.toBe('23514');
        await expect(limit(3, 6001)).resolves.toBe('23514');
        await expect(limit(4, 6000)).resolves.toBe('inserted');
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { tokenHash: HASH(5), expiresAt: new Date(Date.now() - 1000) })),
          ),
        ).resolves.toBe('23514');
      });
    });

    it('a token cannot name a member or a creator of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);

        await expect(
          outcome(
            db.orm.insert(memberToken).values(tokenRow(a, { memberId: b.members.member.id })),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(
            db.orm.insert(memberToken).values(tokenRow(a, { createdBy: b.members.owner.id })),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(
            db.orm
              .insert(memberToken)
              .values(tokenRow(a, { createdBy: a.members.owner.id, memberId: a.members.guest.id })),
          ),
        ).resolves.toBe('inserted');
      });
    });

    it('client_name over 64 characters is refused on mcp_grant, issue_activity and event', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const issueId = a.issues.eng[0]?.id as string;
        const activity = (clientName: string | null) =>
          outcome(
            db.orm.insert(issueActivity).values({
              workspaceId: a.workspaceId,
              teamId: a.teams.eng.id,
              issueId,
              actorId: a.members.owner.id,
              client: 'mcp',
              clientName,
              type: 'issue.field_changed',
              field: 'title',
              fromValue: 'Old',
              toValue: 'New',
            }),
          );
        const ev = (clientName: string | null) =>
          outcome(
            db.orm.insert(event).values({
              workspaceId: a.workspaceId,
              teamId: a.teams.eng.id,
              type: 'issue.created',
              version: 1,
              actorId: a.members.owner.id,
              client: 'mcp',
              clientName,
              subjectType: 'issue',
              subjectId: issueId,
            }),
          );
        const grant = (clientName: string, n: number) =>
          outcome(
            db.orm
              .insert(mcpGrant)
              .values(grantRow(a, { clientName, clientId: `https://c${n}.example.test/m.json` })),
          );

        await expect(grant('x'.repeat(64), 1)).resolves.toBe('inserted');
        await expect(grant('x'.repeat(65), 2)).resolves.toBe('23514');
        await expect(grant('', 3)).resolves.toBe('23514');
        await expect(activity('x'.repeat(64))).resolves.toBe('inserted');
        await expect(activity('x'.repeat(65))).resolves.toBe('23514');
        await expect(activity('')).resolves.toBe('23514');
        await expect(activity(null)).resolves.toBe('inserted');
        await expect(ev('x'.repeat(64))).resolves.toBe('inserted');
        await expect(ev('x'.repeat(65))).resolves.toBe('23514');
        await expect(ev('')).resolves.toBe('23514');
        await expect(ev(null)).resolves.toBe('inserted');
      });
    });

    it('a grant has a known kind, bounded text fields and a refresh hash that is unique', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const grant = (over: Partial<typeof mcpGrant.$inferInsert>) =>
          outcome(db.orm.insert(mcpGrant).values(grantRow(a, over)));

        await expect(grant({ clientKind: 'manual' as 'cimd' })).resolves.toBe('23514');
        await expect(grant({ clientId: `https://e.test/${'x'.repeat(2048)}` })).resolves.toBe(
          '23514',
        );
        await expect(grant({ redirectHost: '' })).resolves.toBe('23514');
        await expect(grant({ redirectHost: 'h'.repeat(256) })).resolves.toBe('23514');
        await expect(grant({ clientKind: 'dcr', refreshHash: HASH(1) })).resolves.toBe('inserted');
        await expect(grant({ clientKind: 'dcr', refreshHash: HASH(1) })).resolves.toBe('23505');
        // Two grants may both have no refresh credential, and a rotated-out hash may repeat.
        await expect(grant({ previousRefreshHash: HASH(7) })).resolves.toBe('inserted');
        await expect(grant({ previousRefreshHash: HASH(7) })).resolves.toBe('inserted');
        const [stored] = await db.orm.select().from(mcpGrant).limit(1);
        expect(stored?.revokedAt).toBeNull();
        expect(stored?.lastUsedAt).toBeNull();
      });
    });

    it('a grant and its tokens go when the member is deleted', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const person = await addMember(db.orm, a.workspaceId, 'member');
        const [grant] = await db.orm
          .insert(mcpGrant)
          .values(grantRow(a, { memberId: person.id }))
          .returning();
        await db.orm
          .insert(memberToken)
          .values(tokenRow(a, { memberId: person.id, tokenHash: HASH(1) }));
        await db.orm.insert(memberToken).values(
          tokenRow(a, {
            memberId: person.id,
            tokenHash: HASH(2),
            kind: 'oauth',
            name: null,
            grantId: grant?.id,
          }),
        );
        await db.orm
          .insert(oauthCode)
          .values(codeRow(a, { memberId: person.id, grantId: grant?.id }));

        await db.orm.delete(member).where(eq(member.id, person.id));

        const left = await db.pool.query(
          `select (select count(*) from member_token where member_id = $1)::int as tokens,
                  (select count(*) from mcp_grant where member_id = $1)::int as grants,
                  (select count(*) from oauth_code where member_id = $1)::int as codes`,
          [person.id],
        );
        expect(left.rows[0]).toEqual({ tokens: 0, grants: 0, codes: 0 });
      });
    });

    it('deleting a grant deletes its tokens and its codes, not the personal tokens of the member', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const grant = await insertGrant(db, a);
        await db.orm.insert(memberToken).values(tokenRow(a, { tokenHash: HASH(1) }));
        await db.orm.insert(memberToken).values(
          tokenRow(a, {
            tokenHash: HASH(2),
            kind: 'oauth',
            name: null,
            grantId: grant.id,
          }),
        );
        await db.orm.insert(oauthCode).values(codeRow(a, { grantId: grant.id }));
        // A code of a first authorization has no grant yet and is not checked.
        await db.orm.insert(oauthCode).values(codeRow(a, { codeHash: HASH(10) }));

        await db.orm.delete(mcpGrant).where(eq(mcpGrant.id, grant.id));

        const left = await db.pool.query<{ kind: string }>('select kind from member_token');
        expect(left.rows).toEqual([{ kind: 'personal' }]);
        const codes = await db.pool.query<{ code_hash: string }>(
          'select code_hash from oauth_code',
        );
        expect(codes.rows).toEqual([{ code_hash: HASH(10) }]);
      });
    });

    it('a code with a 42-character challenge is refused', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const code = (n: number, codeChallenge: string) =>
          outcome(
            db.orm.insert(oauthCode).values(codeRow(a, { codeHash: HASH(n), codeChallenge })),
          );

        await expect(code(1, 'c'.repeat(42))).resolves.toBe('23514');
        await expect(code(2, 'c'.repeat(44))).resolves.toBe('23514');
        await expect(code(3, 'c'.repeat(43))).resolves.toBe('inserted');
        await expect(code(3, 'c'.repeat(43))).resolves.toBe('23505');
        await expect(
          outcome(
            db.orm.insert(oauthCode).values(
              codeRow(a, {
                codeHash: HASH(4),
                memberId: a.members.owner.id,
                workspaceId: a.workspaceId,
              }),
            ),
          ),
        ).resolves.toBe('inserted');
      });
    });

    it('a code cannot name a member or a grant of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const grantOfB = await insertGrant(db, b);

        await expect(
          outcome(db.orm.insert(oauthCode).values(codeRow(a, { memberId: b.members.member.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(oauthCode).values(codeRow(a, { grantId: grantOfB.id }))),
        ).resolves.toBe('23503');
      });
    });

    it('an mcp_call outcome outside the list is refused', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const call = (over: Partial<typeof mcpCall.$inferInsert>) =>
          outcome(
            db.orm.insert(mcpCall).values({
              workspaceId: a.workspaceId,
              memberId: a.members.member.id,
              tokenId: randomUUID(),
              clientName: 'Example client',
              tool: 'issue_get',
              outcome: 'ok',
              durationMs: 12,
              ...over,
            }),
          );

        for (const value of ['ok', 'tool_error', 'refused', 'rate_limited', 'error']) {
          await expect(call({ outcome: value as 'ok' })).resolves.toBe('inserted');
        }
        await expect(call({ outcome: 'success' as 'ok' })).resolves.toBe('23514');
        await expect(call({ tool: '' })).resolves.toBe('23514');
        await expect(call({ tool: 't'.repeat(129) })).resolves.toBe('23514');
        await expect(call({ tool: 't'.repeat(128) })).resolves.toBe('inserted');
        await expect(call({ durationMs: -1 })).resolves.toBe('23514');
        await expect(call({ memberId: randomUUID() })).resolves.toBe('23503');
      });
    });

    it('call rows outlive the token and the grant they name, and go with the member', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const person = await addMember(db.orm, a.workspaceId, 'member');
        const [token] = await db.orm
          .insert(memberToken)
          .values(tokenRow(a, { memberId: person.id }))
          .returning();
        await db.orm.insert(mcpCall).values({
          workspaceId: a.workspaceId,
          memberId: person.id,
          tokenId: token?.id as string,
          clientName: 'Example client',
          tool: 'issue_get',
          outcome: 'ok',
          durationMs: 3,
        });

        await db.orm.delete(memberToken).where(eq(memberToken.id, token?.id as string));
        const kept = await db.pool.query('select 1 from mcp_call where member_id = $1', [
          person.id,
        ]);
        expect(kept.rowCount).toBe(1);

        await db.orm.delete(member).where(eq(member.id, person.id));
        const gone = await db.pool.query('select 1 from mcp_call where member_id = $1', [
          person.id,
        ]);
        expect(gone.rowCount).toBe(0);
      });
    });

    it('the tables are read by workspace and member through indexes', async () => {
      await withTempDatabase(async (db) => {
        const rows = await db.pool.query<{ indexname: string }>(
          `select indexname from pg_indexes
            where tablename in ('member_token', 'mcp_grant', 'mcp_call', 'oauth_code')`,
        );
        const names = rows.rows.map((r) => r.indexname);
        expect(names).toEqual(
          expect.arrayContaining([
            'member_token_member_idx',
            'mcp_grant_member_idx',
            'mcp_grant_previous_refresh_idx',
            'member_token_grant_idx',
            'oauth_code_grant_idx',
            'mcp_call_workspace_created_idx',
            'mcp_call_member_created_idx',
          ]),
        );
      });
    });
  });

  describe('comments, attachments and documents', () => {
    const outcome = (insertion: PromiseLike<unknown>) =>
      Promise.resolve(insertion)
        .then(() => 'inserted')
        .catch((error) => pgErrorCode(error) ?? 'unknown error');
    const firstIssue = (f: WorkspaceFixture) => {
      const row = f.issues.eng[0];
      if (!row) throw new Error('fixture has no ENG issue');
      return row;
    };
    const commentOn = (f: WorkspaceFixture, over: Partial<typeof comment.$inferInsert> = {}) => ({
      workspaceId: f.workspaceId,
      teamId: f.teams.eng.id,
      issueId: firstIssue(f).id,
      authorId: f.members.member.id,
      body: 'Looks right to me.',
      ...over,
    });
    const fileOn = (f: WorkspaceFixture, over: Partial<typeof attachment.$inferInsert> = {}) => ({
      workspaceId: f.workspaceId,
      teamId: f.teams.eng.id,
      issueId: firstIssue(f).id,
      uploaderId: f.members.member.id,
      fileName: 'shot.png',
      contentType: 'image/png',
      sizeBytes: 1000,
      storageKey: `w/${crypto.randomUUID()}`,
      status: 'pending' as 'pending' | 'ready',
      ...over,
    });
    const docIn = (f: WorkspaceFixture, over: Partial<typeof document.$inferInsert> = {}) => ({
      workspaceId: f.workspaceId,
      teamId: f.teams.eng.id,
      title: 'Runbook',
      createdBy: f.members.member.id,
      updatedBy: f.members.member.id,
      ...over,
    });
    const insertComment = async (
      db: { orm: Parameters<typeof createWorkspaceFixture>[0] },
      values: typeof comment.$inferInsert,
    ) => {
      const [row] = await db.orm.insert(comment).values(values).returning();
      if (!row) throw new Error('comment insert returned no row');
      return row;
    };

    it('a comment cannot point at an issue, a team or an author of another workspace', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);

        await expect(
          outcome(
            db.orm.insert(comment).values(
              commentOn(a, {
                issueId: firstIssue(b).id,
              }),
            ),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(comment).values(commentOn(a, { teamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(comment).values(commentOn(a, { authorId: b.members.member.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(comment).values(commentOn(a)))).resolves.toBe(
          'inserted',
        );
      });
    });

    it('a reply whose parent belongs to another issue is refused', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const other = a.issues.eng[1];
        if (!other) throw new Error('fixture has no second ENG issue');
        const root = await insertComment(db, commentOn(a));

        await expect(
          outcome(
            db.orm.insert(comment).values(commentOn(a, { issueId: other.id, parentId: root.id })),
          ),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(comment).values(commentOn(a, { parentId: root.id }))),
        ).resolves.toBe('inserted');
      });
    });

    it('a comment is never its own parent and its body is at most 20,000 characters', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const ownId = '00000000-0000-4000-8000-0000000000c1';

        await expect(
          outcome(db.orm.insert(comment).values(commentOn(a, { id: ownId, parentId: ownId }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(comment).values(commentOn(a, { body: 'a'.repeat(20_001) }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(comment).values(commentOn(a, { body: 'a'.repeat(20_000) }))),
        ).resolves.toBe('inserted');
      });
    });

    it('reactions must be a JSON object and default to an empty one', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const stored = await insertComment(db, commentOn(a));
        expect(stored.reactions).toEqual({});

        const setTo = (value: string) =>
          outcome(
            db.pool.query('update comment set reactions = $1::jsonb where id = $2', [
              value,
              stored.id,
            ]),
          );
        await expect(setTo('[]')).resolves.toBe('23514');
        await expect(setTo('"x"')).resolves.toBe('23514');
        await expect(setTo('null')).resolves.toBe('23514');
        await expect(setTo('{"👍":["m1"]}')).resolves.toBe('inserted');
      });
    });

    it('only a thread root can be resolved', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const root = await insertComment(db, commentOn(a));
        const reply = await insertComment(db, commentOn(a, { parentId: root.id }));
        const resolve = (id: string) =>
          outcome(
            db.pool.query(
              'update comment set resolved_at = now(), resolved_by = $1 where id = $2',
              [a.members.admin.id, id],
            ),
          );

        await expect(resolve(reply.id)).resolves.toBe('23514');
        await expect(resolve(root.id)).resolves.toBe('inserted');
        await expect(
          outcome(
            db.pool.query('update comment set resolved_by = $1 where id = $2', [
              (await createWorkspaceFixture(db.orm)).members.admin.id,
              root.id,
            ]),
          ),
        ).resolves.toBe('23503');
      });
    });

    it('comment_edit follows its comment and cannot cross workspaces', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const stored = await insertComment(db, commentOn(a));
        const edit = (over: Partial<typeof commentEdit.$inferInsert> = {}) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: stored.issueId,
          commentId: stored.id,
          body: 'First draft',
          editedBy: a.members.member.id,
          ...over,
        });

        await expect(
          outcome(db.orm.insert(commentEdit).values(edit({ editedBy: b.members.member.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(commentEdit).values(edit({ commentId: crypto.randomUUID() }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(commentEdit).values(edit()))).resolves.toBe('inserted');

        await db.orm.delete(comment).where(eq(comment.id, stored.id));
        const left = await db.orm.select().from(commentEdit);
        expect(left).toHaveLength(0);
      });
    });

    it('an attachment size stays within 1 byte and 25 MiB, and its name within 1..200 characters', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const size = (sizeBytes: number) =>
          outcome(db.orm.insert(attachment).values(fileOn(a, { sizeBytes })));

        await expect(size(0)).resolves.toBe('23514');
        await expect(size(26_214_401)).resolves.toBe('23514');
        await expect(size(1)).resolves.toBe('inserted');
        await expect(size(26_214_400)).resolves.toBe('inserted');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { fileName: '' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { fileName: 'n'.repeat(201) }))),
        ).resolves.toBe('23514');
      });
    });

    it('an attachment has a unique storage key, a known status and cannot cross workspaces', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);
        const first = fileOn(a);

        await expect(outcome(db.orm.insert(attachment).values(first))).resolves.toBe('inserted');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { storageKey: first.storageKey }))),
        ).resolves.toBe('23505');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { status: 'uploaded' as 'ready' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { issueId: firstIssue(b).id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { uploaderId: b.members.member.id }))),
        ).resolves.toBe('23503');
      });
    });

    it('a ready attachment has a ready_at and a pending one has none', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);

        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { status: 'ready' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(attachment).values(fileOn(a, { readyAt: new Date() }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(
            db.orm.insert(attachment).values(fileOn(a, { status: 'ready', readyAt: new Date() })),
          ),
        ).resolves.toBe('inserted');
      });
    });

    it('a document cannot use a team of another workspace and keeps its revisions', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const b = await createWorkspaceFixture(db.orm);

        await expect(
          outcome(db.orm.insert(document).values(docIn(a, { teamId: b.teams.eng.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(document).values(docIn(a, { createdBy: b.members.member.id }))),
        ).resolves.toBe('23503');
        await expect(
          outcome(db.orm.insert(document).values(docIn(a, { title: '' }))),
        ).resolves.toBe('23514');
        await expect(
          outcome(db.orm.insert(document).values(docIn(a, { title: 't'.repeat(256) }))),
        ).resolves.toBe('23514');
        const [doc] = await db.orm.insert(document).values(docIn(a)).returning();
        if (!doc) throw new Error('document insert returned no row');
        expect(doc.body).toBe('');
        expect(doc.archivedAt).toBeNull();

        const revision = (over: Partial<typeof documentRevision.$inferInsert> = {}) => ({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          documentId: doc.id,
          title: 'Old title',
          body: 'Old body',
          editedBy: a.members.member.id,
          ...over,
        });
        await expect(
          outcome(db.orm.insert(documentRevision).values(revision({ teamId: a.teams.ops.id }))),
        ).resolves.toBe('23503');
        await expect(outcome(db.orm.insert(documentRevision).values(revision()))).resolves.toBe(
          'inserted',
        );
        await db.orm.delete(document).where(eq(document.id, doc.id));
        expect(await db.orm.select().from(documentRevision)).toHaveLength(0);
      });
    });

    it('deleting an issue row cascades its comments, edits and attachments', async () => {
      await withTempDatabase(async (db) => {
        const a = await createWorkspaceFixture(db.orm);
        const target = firstIssue(a);
        const root = await insertComment(db, commentOn(a));
        await insertComment(db, commentOn(a, { parentId: root.id }));
        await db.orm.insert(commentEdit).values({
          workspaceId: a.workspaceId,
          teamId: a.teams.eng.id,
          issueId: target.id,
          commentId: root.id,
          body: 'Earlier text',
          editedBy: a.members.member.id,
        });
        await db.orm.insert(attachment).values(fileOn(a));

        await db.orm.delete(issue).where(eq(issue.id, target.id));

        expect(await db.orm.select().from(comment)).toHaveLength(0);
        expect(await db.orm.select().from(commentEdit)).toHaveLength(0);
        expect(await db.orm.select().from(attachment)).toHaveLength(0);
      });
    });

    it('has the indexes the per-issue reads walk', async () => {
      await withTempDatabase(async (db) => {
        const names = async (table: string) =>
          (
            await db.pool.query<{ indexname: string }>(
              'select indexname from pg_indexes where tablename = $1',
              [table],
            )
          ).rows.map((row) => row.indexname);

        expect(await names('comment')).toContain('comment_issue_created_idx');
        expect(await names('attachment')).toEqual(
          expect.arrayContaining(['attachment_issue_idx', 'attachment_status_created_idx']),
        );
        expect(await names('document')).toContain('document_team_updated_idx');
      });
    });
  });

  it('createWorkspaceFixture honours email overrides', async () => {
    await withTempDatabase(async (db) => {
      const a = await createWorkspaceFixture(db.orm, {
        email: { owner: 'shared@example.test' },
      });
      const b = await createWorkspaceFixture(db.orm, {
        email: { owner: 'shared@example.test' },
      });

      expect(a.members.owner.email).toBe('shared@example.test');
      expect(b.members.owner.email).toBe('shared@example.test');
      expect(a.members.admin.email).not.toBe('shared@example.test');
    });
  });
});

// The outbox is numbered per workspace by a deferred constraint trigger as the transaction commits (event_assign_seq):
// a reader that has seen number N has seen every committed event below N, and a rolled back transaction uses none.
describe.skipIf(!databaseUrl)('event numbering at commit (Postgres)', () => {
  const getDb = useSharedDatabase();

  // The invariant of the whole file: whatever a test did, no committed row is left without a number.
  afterEach(async () => {
    const { rows } = await getDb().pool.query<{ unnumbered: string }>(
      'select count(*) as unnumbered from event where seq is null',
    );
    expect(rows[0]?.unnumbered).toBe('0');
  });

  type Queryable = Pick<pg.Pool, 'query'>;
  type Inserted = { id: string; ord: string };

  /** `count` plain event rows in one statement, the way the recorders insert them (no number). */
  const insertEvents = async (
    q: Queryable,
    f: WorkspaceFixture,
    count = 1,
  ): Promise<Inserted[]> => {
    const { rows } = await q.query<Inserted>(
      `insert into event (workspace_id, team_id, type, version, actor_id, client, subject_type, subject_id, data)
       select $1::uuid, $2::uuid, 'issue.created', 1, $3::uuid, 'web', 'issue', gen_random_uuid(), '{}'::jsonb
         from generate_series(1, $4::int)
       returning id, ord`,
      [f.workspaceId, f.teams.eng.id, f.members.owner.id, count],
    );
    return rows;
  };

  const seqsOf = async (q: Queryable, ids: string[]): Promise<(string | null)[]> => {
    const { rows } = await q.query<{ id: string; seq: string | null }>(
      'select id, seq from event where id = any($1::uuid[])',
      [ids],
    );
    return ids.map((id) => rows.find((row) => row.id === id)?.seq ?? null);
  };

  const inTransaction = async <T>(
    db: Db,
    run: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> => {
    const client = await db.pool.connect();
    try {
      await client.query('begin');
      const value = await run(client);
      await client.query('commit');
      return value;
    } catch (error) {
      await client.query('rollback').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  it('an event inserted and committed has a seq', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const [row] = await insertEvents(db.pool, f);
    expect(row).toBeDefined();
    expect(await seqsOf(db.pool, [row?.id ?? ''])).toEqual(['1']);
  });

  it('an event is unnumbered inside its own transaction and numbered after the commit', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const writer = await db.pool.connect();
    try {
      await writer.query('begin');
      const [row] = await insertEvents(writer, f);
      const id = row?.id ?? '';
      expect(await seqsOf(writer, [id])).toEqual([null]);
      // Another connection cannot see the row at all before the commit.
      expect((await db.pool.query('select 1 from event where id = $1', [id])).rowCount).toBe(0);
      await writer.query('commit');
      expect(await seqsOf(db.pool, [id])).toEqual(['1']);
    } finally {
      writer.release();
    }
  });

  it('a batch of three events in one transaction gets three consecutive numbers in ord order', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await insertEvents(db.pool, f, 2);
    const batch = await inTransaction(db, async (client) => {
      const first = await insertEvents(client, f, 1);
      const rest = await insertEvents(client, f, 2);
      return [...first, ...rest];
    });
    const { rows } = await db.pool.query<{ id: string; seq: string }>(
      'select id, seq from event where id = any($1::uuid[]) order by ord',
      [batch.map((row) => row.id)],
    );
    expect(rows.map((row) => row.id)).toEqual(batch.map((row) => row.id));
    expect(rows.map((row) => row.seq)).toEqual(['3', '4', '5']);
  });

  it('a rolled back transaction uses no number', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const [first] = await insertEvents(db.pool, f);
    const abandoned = await db.pool.connect();
    try {
      await abandoned.query('begin');
      await insertEvents(abandoned, f, 3);
      await abandoned.query('rollback');
    } finally {
      abandoned.release();
    }
    const [second] = await insertEvents(db.pool, f);
    expect(await seqsOf(db.pool, [first?.id ?? '', second?.id ?? ''])).toEqual(['1', '2']);
    const sequence = await db.pool.query<{ last_seq: string }>(
      'select last_seq from event_sequence where workspace_id = $1',
      [f.workspaceId],
    );
    expect(sequence.rows[0]?.last_seq).toBe('2');
  });

  it('two workspaces number independently', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    const inA = await insertEvents(db.pool, a, 3);
    const inB = await insertEvents(db.pool, b, 1);
    const moreA = await insertEvents(db.pool, a, 1);
    expect(
      await seqsOf(
        db.pool,
        inB.map((row) => row.id),
      ),
    ).toEqual(['1']);
    expect(
      await seqsOf(
        db.pool,
        [...inA, ...moreA].map((row) => row.id),
      ),
    ).toEqual(['1', '2', '3', '4']);
  });

  it('a transaction that writes two workspaces numbers both', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    const both = await inTransaction(db, async (client) => [
      ...(await insertEvents(client, a, 2)),
      ...(await insertEvents(client, b, 1)),
    ]);
    expect(
      await seqsOf(
        db.pool,
        both.map((row) => row.id),
      ),
    ).toEqual(['1', '2', '1']);
  });

  it('a savepoint that is rolled back leaves no number gap', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const kept = await inTransaction(db, async (client) => {
      const before = await insertEvents(client, f);
      await client.query('savepoint attempt');
      await insertEvents(client, f, 2);
      await client.query('rollback to savepoint attempt');
      const after = await insertEvents(client, f);
      return [...before, ...after];
    });
    expect(
      await seqsOf(
        db.pool,
        kept.map((row) => row.id),
      ),
    ).toEqual(['1', '2']);
  });

  it('event.ord increases in insertion order across a multi-row insert', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const rows = await insertEvents(db.pool, f, 5);
    const ords = rows.map((row) => BigInt(row.ord));
    expect(ords).toHaveLength(5);
    for (let i = 1; i < ords.length; i++) expect(ords[i]).toBeGreaterThan(ords[i - 1] ?? 0n);
  });

  it('event_sequence has one row per workspace that has events', async () => {
    const db = getDb();
    const withEvents = await createWorkspaceFixture(db.orm);
    const without = await createWorkspaceFixture(db.orm);
    await insertEvents(db.pool, withEvents, 3);
    const { rows } = await db.pool.query<{
      workspace_id: string;
      last_seq: string;
      pruned_through: string;
    }>(
      'select workspace_id, last_seq, pruned_through from event_sequence where workspace_id = any($1::uuid[])',
      [[withEvents.workspaceId, without.workspaceId]],
    );
    expect(rows).toEqual([
      { workspace_id: withEvents.workspaceId, last_seq: '3', pruned_through: '0' },
    ]);
    const mismatched = await db.pool.query(
      `select 1 from (select distinct workspace_id from event) e
         full join event_sequence s using (workspace_id)
        where e.workspace_id is null or s.workspace_id is null`,
    );
    expect(mismatched.rowCount).toBe(0);
  });

  it('the event table has the unique number per workspace and the index of open transactions', async () => {
    const db = getDb();
    const { rows } = await db.pool.query<{ indexname: string; indexdef: string }>(
      "select indexname, indexdef from pg_indexes where tablename = 'event'",
    );
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));
    expect(byName.get('event_workspace_seq_unique')).toMatch(
      /UNIQUE INDEX .*\(workspace_id, seq\)/,
    );
    expect(byName.get('event_unnumbered_idx')).toMatch(/\(workspace_id\) WHERE \(seq IS NULL\)/);
  });
});

// Handoffs are private to the sender and the recipients, so the database holds the shape the service layer relies on:
// numbers per workspace, one row per recipient, bounded text, same-workspace links and cascades.
describe.skipIf(!databaseUrl)('handoff tables (Postgres)', () => {
  const getDb = useSharedDatabase();

  const base = (f: WorkspaceFixture, number: number, over: Record<string, unknown> = {}) => ({
    workspaceId: f.workspaceId,
    number,
    senderId: f.members.owner.id,
    title: 'Hand over the release notes',
    body: 'Body',
    releaseAt: new Date(Date.now() + 60_000),
    ...over,
  });
  const outcome = (p: PromiseLike<unknown>) =>
    Promise.resolve(p).then(
      () => 'inserted',
      (error) => pgErrorCode(error),
    );

  it('handoff numbers are unique per workspace and independent across workspaces', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    await orm.insert(handoff).values(base(a, 1));
    await expect(outcome(orm.insert(handoff).values(base(a, 1)))).resolves.toBe('23505');
    await expect(outcome(orm.insert(handoff).values(base(b, 1)))).resolves.toBe('inserted');
    await expect(outcome(orm.insert(handoff).values(base(a, 2)))).resolves.toBe('inserted');
  });

  it('a recipient row is unique per handoff and member', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [h] = await orm.insert(handoff).values(base(f, 1)).returning();
    const row = {
      handoffId: h?.id ?? '',
      workspaceId: f.workspaceId,
      memberId: f.members.member.id,
    };
    await orm.insert(handoffRecipient).values(row);
    await expect(outcome(orm.insert(handoffRecipient).values(row))).resolves.toBe('23505');
    await expect(
      outcome(orm.insert(handoffRecipient).values({ ...row, memberId: f.members.admin.id })),
    ).resolves.toBe('inserted');
  });

  it('title, message, project and body limits are enforced by the database', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    let n = 0;
    const put = (over: Record<string, unknown>) =>
      outcome(orm.insert(handoff).values(base(f, ++n, over)));
    await expect(put({ title: 'x'.repeat(200) })).resolves.toBe('inserted');
    await expect(put({ title: 'x'.repeat(201) })).resolves.toBe('23514');
    await expect(put({ title: '' })).resolves.toBe('23514');
    await expect(put({ message: 'm'.repeat(200) })).resolves.toBe('inserted');
    await expect(put({ message: 'm'.repeat(201) })).resolves.toBe('23514');
    await expect(put({ project: 'p'.repeat(64) })).resolves.toBe('inserted');
    await expect(put({ project: 'p'.repeat(65) })).resolves.toBe('23514');
    await expect(put({ project: 'bad project!' })).resolves.toBe('23514');
    await expect(put({ project: 'ok.proj_1-x' })).resolves.toBe('inserted');
    await expect(put({ body: 'b'.repeat(100000) })).resolves.toBe('inserted');
    await expect(put({ body: 'b'.repeat(100001) })).resolves.toBe('23514');
  });

  it('released_at cannot precede created_at', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const createdAt = new Date();
    const put = (n: number, releasedAt: Date) =>
      outcome(orm.insert(handoff).values(base(f, n, { createdAt, releasedAt })));
    await expect(put(1, new Date(createdAt.getTime() - 1))).resolves.toBe('23514');
    await expect(put(2, createdAt)).resolves.toBe('inserted');
  });

  it('closed_by_sender_at needs status done', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [h] = await orm.insert(handoff).values(base(f, 1)).returning();
    const row = {
      handoffId: h?.id ?? '',
      workspaceId: f.workspaceId,
      closedBySenderAt: new Date(),
    };
    await expect(
      outcome(
        orm
          .insert(handoffRecipient)
          .values({ ...row, memberId: f.members.member.id, status: 'working' }),
      ),
    ).resolves.toBe('23514');
    await expect(
      outcome(
        orm
          .insert(handoffRecipient)
          .values({ ...row, memberId: f.members.admin.id, status: 'done' }),
      ),
    ).resolves.toBe('inserted');
  });

  it('a recipient status outside the four steps is refused', async () => {
    const { pool, orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [h] = await orm.insert(handoff).values(base(f, 1)).returning();
    await expect(
      pool
        .query(
          `insert into handoff_recipient (handoff_id, workspace_id, member_id, status) values ($1, $2, $3, 'seen')`,
          [h?.id, f.workspaceId, f.members.member.id],
        )
        .then(
          () => 'inserted',
          (e) => pgErrorCode(e),
        ),
    ).resolves.toBe('23514');
  });

  it('reply_to_id and issue_id must belong to the same workspace', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    const [other] = await orm.insert(handoff).values(base(b, 1)).returning();
    const foreignIssue = b.issues.eng[0];
    await expect(
      outcome(orm.insert(handoff).values(base(a, 1, { replyToId: other?.id }))),
    ).resolves.toBe('23503');
    await expect(
      outcome(orm.insert(handoff).values(base(a, 2, { issueId: foreignIssue?.id }))),
    ).resolves.toBe('23503');
    const [own] = await orm.insert(handoff).values(base(a, 3)).returning();
    await expect(
      outcome(
        orm
          .insert(handoff)
          .values(base(a, 4, { replyToId: own?.id, issueId: a.issues.eng[0]?.id })),
      ),
    ).resolves.toBe('inserted');
  });

  it('a recipient and a sender must be members of the handoff workspace', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    await expect(
      outcome(orm.insert(handoff).values(base(a, 1, { senderId: b.members.owner.id }))),
    ).resolves.toBe('23503');
    const [h] = await orm.insert(handoff).values(base(a, 2)).returning();
    await expect(
      outcome(
        orm.insert(handoffRecipient).values({
          handoffId: h?.id ?? '',
          workspaceId: a.workspaceId,
          memberId: b.members.member.id,
        }),
      ),
    ).resolves.toBe('23503');
  });

  it('deleting a handoff deletes its recipients', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [h] = await orm.insert(handoff).values(base(f, 1)).returning();
    await orm.insert(handoffRecipient).values([
      { handoffId: h?.id ?? '', workspaceId: f.workspaceId, memberId: f.members.member.id },
      { handoffId: h?.id ?? '', workspaceId: f.workspaceId, memberId: f.members.admin.id },
    ]);
    await orm.delete(handoff).where(eq(handoff.id, h?.id ?? ''));
    const left = await orm
      .select()
      .from(handoffRecipient)
      .where(eq(handoffRecipient.handoffId, h?.id ?? ''));
    expect(left).toEqual([]);
  });

  it('deleting an issue clears issue_id and keeps the handoff', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [created] = await orm
      .insert(issue)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams.eng.id,
        number: 900,
        title: 'Linked from a handoff',
        stateId: f.states.eng.backlog.id,
        creatorId: f.members.owner.id,
      })
      .returning();
    const [h] = await orm
      .insert(handoff)
      .values(base(f, 1, { issueId: created?.id }))
      .returning();
    await orm.delete(issue).where(eq(issue.id, created?.id ?? ''));
    const [after] = await orm
      .select()
      .from(handoff)
      .where(eq(handoff.id, h?.id ?? ''));
    expect(after?.issueId).toBeNull();
    expect(after?.workspaceId).toBe(f.workspaceId);
  });

  it('deleting a replied-to handoff clears reply_to_id and keeps the reply', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [first] = await orm.insert(handoff).values(base(f, 1)).returning();
    const [reply] = await orm
      .insert(handoff)
      .values(base(f, 2, { replyToId: first?.id }))
      .returning();
    await orm.delete(handoff).where(eq(handoff.id, first?.id ?? ''));
    const [after] = await orm
      .select()
      .from(handoff)
      .where(eq(handoff.id, reply?.id ?? ''));
    expect(after?.replyToId).toBeNull();
  });

  it('the counter is one row per workspace and starts at zero', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    await orm.insert(handoffCounter).values({ workspaceId: f.workspaceId });
    const [row] = await orm
      .select()
      .from(handoffCounter)
      .where(eq(handoffCounter.workspaceId, f.workspaceId));
    expect(row?.lastNumber).toBe(0);
    await expect(
      outcome(orm.insert(handoffCounter).values({ workspaceId: f.workspaceId })),
    ).resolves.toBe('23505');
  });

  it('the release job finds unreleased handoffs through a partial index', async () => {
    const { pool } = getDb();
    const { rows } = await pool.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where indexname = 'handoff_unreleased_idx'",
    );
    expect(rows[0]?.indexdef).toMatch(/\(release_at\) WHERE \(released_at IS NULL\)/);
  });
});

describe.skipIf(!databaseUrl)('planning model (Postgres)', () => {
  const getDb = useSharedDatabase();

  const outcome = (promise: PromiseLike<unknown>) =>
    Promise.resolve(promise)
      .then(() => 'inserted')
      .catch(pgErrorCode);

  const at = (day: string) => new Date(`${day}T00:00:00Z`);

  async function makeCycle(
    db: Db,
    f: WorkspaceFixture,
    teamId: string,
    number: number,
    day = '2027-01-04',
  ) {
    const [row] = await db.orm
      .insert(cycle)
      .values({
        workspaceId: f.workspaceId,
        teamId,
        number,
        startsAt: at(day),
        endsAt: new Date(at(day).getTime() + 14 * 86_400_000),
        timezone: 'UTC',
      })
      .returning();
    if (!row) throw new Error('cycle insert returned no row');
    return row;
  }

  async function makeProject(db: Db, f: WorkspaceFixture, teamIds: string[] = []) {
    const [row] = await db.orm
      .insert(project)
      .values({ workspaceId: f.workspaceId, name: 'Launch', createdBy: f.members.owner.id })
      .returning();
    if (!row) throw new Error('project insert returned no row');
    for (const teamId of teamIds) {
      await db.orm
        .insert(projectTeam)
        .values({ workspaceId: f.workspaceId, projectId: row.id, teamId });
    }
    return row;
  }

  async function makeMilestone(db: Db, f: WorkspaceFixture, projectId: string) {
    const [row] = await db.orm
      .insert(projectMilestone)
      .values({ workspaceId: f.workspaceId, projectId, name: 'Beta' })
      .returning();
    if (!row) throw new Error('milestone insert returned no row');
    return row;
  }

  async function makeIssue(db: Db, f: WorkspaceFixture, teamKey: 'eng' | 'ops', number: number) {
    const [row] = await db.orm
      .insert(issue)
      .values({
        workspaceId: f.workspaceId,
        teamId: f.teams[teamKey].id,
        number,
        title: 'Planned',
        stateId: f.states[teamKey].backlog.id,
        creatorId: f.members.owner.id,
      })
      .returning();
    if (!row) throw new Error('issue insert returned no row');
    return row;
  }

  it('an issue cannot point at a cycle of another team', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const opsCycle = await makeCycle(db, f, f.teams.ops.id, 1);
    const row = await makeIssue(db, f, 'eng', 901);
    await expect(
      outcome(db.orm.update(issue).set({ cycleId: opsCycle.id }).where(eq(issue.id, row.id))),
    ).resolves.toBe('23503');
    const engCycle = await makeCycle(db, f, f.teams.eng.id, 1);
    await expect(
      outcome(db.orm.update(issue).set({ cycleId: engCycle.id }).where(eq(issue.id, row.id))),
    ).resolves.toBe('inserted');
  });

  it('a cycle of another workspace cannot be used', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    // The cycle names a team of workspace b under workspace a's id: the composite key refuses it.
    await expect(
      outcome(
        db.orm.insert(cycle).values({
          workspaceId: a.workspaceId,
          teamId: b.teams.eng.id,
          number: 1,
          startsAt: at('2027-01-04'),
          endsAt: at('2027-01-18'),
          timezone: 'UTC',
        }),
      ),
    ).resolves.toBe('23503');
    const bCycle = await makeCycle(db, b, b.teams.eng.id, 1);
    const row = await makeIssue(db, a, 'eng', 902);
    await expect(
      outcome(db.orm.update(issue).set({ cycleId: bCycle.id }).where(eq(issue.id, row.id))),
    ).resolves.toBe('23503');
  });

  it('a milestone of another project cannot be set on an issue', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const one = await makeProject(db, f, [f.teams.eng.id]);
    const two = await makeProject(db, f, [f.teams.eng.id]);
    const milestoneOfTwo = await makeMilestone(db, f, two.id);
    const row = await makeIssue(db, f, 'eng', 903);
    await expect(
      outcome(
        db.orm
          .update(issue)
          .set({ projectId: one.id, projectMilestoneId: milestoneOfTwo.id })
          .where(eq(issue.id, row.id)),
      ),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        db.orm
          .update(issue)
          .set({ projectId: two.id, projectMilestoneId: milestoneOfTwo.id })
          .where(eq(issue.id, row.id)),
      ),
    ).resolves.toBe('inserted');
  });

  it('an issue with a milestone and no project is refused', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const p = await makeProject(db, f, [f.teams.eng.id]);
    const milestone = await makeMilestone(db, f, p.id);
    const row = await makeIssue(db, f, 'eng', 904);
    await expect(
      outcome(
        db.orm.update(issue).set({ projectMilestoneId: milestone.id }).where(eq(issue.id, row.id)),
      ),
    ).resolves.toBe('23514');
  });

  it('deleting a milestone clears issue.project_milestone_id and keeps project_id', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const p = await makeProject(db, f, [f.teams.eng.id]);
    const milestone = await makeMilestone(db, f, p.id);
    const row = await makeIssue(db, f, 'eng', 905);
    await db.orm
      .update(issue)
      .set({ projectId: p.id, projectMilestoneId: milestone.id })
      .where(eq(issue.id, row.id));

    await db.orm.delete(projectMilestone).where(eq(projectMilestone.id, milestone.id));

    const [after] = await db.orm.select().from(issue).where(eq(issue.id, row.id));
    expect(after?.projectMilestoneId).toBeNull();
    expect(after?.projectId).toBe(p.id);
  });

  it('the milestone foreign key clears only the milestone column', async () => {
    const db = getDb();
    const { rows } = await db.pool.query<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'issue_milestone_fk'`,
    );
    expect(rows[0]?.def).toMatch(/ON DELETE SET NULL \(project_milestone_id\)/);
  });

  it('a project target date before its start date is refused', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const base = { workspaceId: f.workspaceId, name: 'Dates', createdBy: f.members.owner.id };
    await expect(
      outcome(
        db.orm
          .insert(project)
          .values({ ...base, startDate: '2027-03-10', targetDate: '2027-03-09' }),
      ),
    ).resolves.toBe('23514');
    await expect(
      outcome(
        db.orm
          .insert(project)
          .values({ ...base, startDate: '2027-03-10', targetDate: '2027-03-10' }),
      ),
    ).resolves.toBe('inserted');
    await expect(
      outcome(db.orm.insert(project).values({ ...base, targetDate: '2027-03-09' })),
    ).resolves.toBe('inserted');
  });

  it('two cycles of one team cannot share a number or a start', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await makeCycle(db, f, f.teams.eng.id, 1, '2027-01-04');
    const base = { workspaceId: f.workspaceId, teamId: f.teams.eng.id, timezone: 'UTC' };
    await expect(
      outcome(
        db.orm
          .insert(cycle)
          .values({ ...base, number: 1, startsAt: at('2027-02-01'), endsAt: at('2027-02-15') }),
      ),
    ).resolves.toBe('23505');
    await expect(
      outcome(
        db.orm
          .insert(cycle)
          .values({ ...base, number: 2, startsAt: at('2027-01-04'), endsAt: at('2027-01-20') }),
      ),
    ).resolves.toBe('23505');
    // Another team may reuse both.
    await expect(
      outcome(
        db.orm.insert(cycle).values({
          workspaceId: f.workspaceId,
          teamId: f.teams.ops.id,
          timezone: 'UTC',
          number: 1,
          startsAt: at('2027-01-04'),
          endsAt: at('2027-01-18'),
        }),
      ),
    ).resolves.toBe('inserted');
  });

  it('a cycle must end after it starts', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    await expect(
      outcome(
        db.orm.insert(cycle).values({
          workspaceId: f.workspaceId,
          teamId: f.teams.eng.id,
          number: 1,
          startsAt: at('2027-01-04'),
          endsAt: at('2027-01-04'),
          timezone: 'UTC',
        }),
      ),
    ).resolves.toBe('23514');
  });

  it('cycle_day has one row per cycle and day', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const c = await makeCycle(db, f, f.teams.eng.id, 1);
    const row = {
      workspaceId: f.workspaceId,
      teamId: f.teams.eng.id,
      cycleId: c.id,
      day: '2027-01-05',
    };
    await expect(outcome(db.orm.insert(cycleDay).values(row))).resolves.toBe('inserted');
    await expect(outcome(db.orm.insert(cycleDay).values(row))).resolves.toBe('23505');
    // The row must name the cycle's own team.
    await expect(
      outcome(
        db.orm.insert(cycleDay).values({ ...row, teamId: f.teams.ops.id, day: '2027-01-06' }),
      ),
    ).resolves.toBe('23503');
  });

  it('team defaults: cycles off, triage off, fibonacci, UTC', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const [row] = await db.orm.select().from(team).where(eq(team.id, f.teams.eng.id));
    expect(row).toMatchObject({
      timezone: 'UTC',
      cyclesEnabled: false,
      cycleWeeks: 2,
      cycleStartWeekday: 1,
      cycleStartMinute: 0,
      cycleUpcoming: 2,
      triageEnabled: false,
      estimateScale: 'fibonacci',
    });
  });

  it('team planning settings stay in range', async () => {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const set = (values: Partial<typeof team.$inferInsert>) =>
      outcome(db.orm.update(team).set(values).where(eq(team.id, f.teams.eng.id)));
    await expect(set({ cycleWeeks: 0 })).resolves.toBe('23514');
    await expect(set({ cycleWeeks: 9 })).resolves.toBe('23514');
    await expect(set({ cycleStartWeekday: 8 })).resolves.toBe('23514');
    await expect(set({ cycleStartMinute: 1440 })).resolves.toBe('23514');
    await expect(set({ cycleUpcoming: 7 })).resolves.toBe('23514');
    await expect(set({ estimateScale: 'tshirt' as never })).resolves.toBe('23514');
    await expect(
      set({
        cycleWeeks: 8,
        cycleStartWeekday: 7,
        cycleStartMinute: 1439,
        cycleUpcoming: 6,
        estimateScale: 'exponential',
      }),
    ).resolves.toBe('inserted');
  });

  it('a project_team row of another workspace is refused', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    const p = await makeProject(db, a);
    await expect(
      outcome(
        db.orm
          .insert(projectTeam)
          .values({ workspaceId: a.workspaceId, projectId: p.id, teamId: b.teams.eng.id }),
      ),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        db.orm
          .insert(projectTeam)
          .values({ workspaceId: b.workspaceId, projectId: p.id, teamId: b.teams.eng.id }),
      ),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        db.orm
          .insert(projectTeam)
          .values({ workspaceId: a.workspaceId, projectId: p.id, teamId: a.teams.eng.id }),
      ),
    ).resolves.toBe('inserted');
  });

  it('a document may name a project of its own workspace only', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    const projectOfB = await makeProject(db, b, [b.teams.eng.id]);
    const projectOfA = await makeProject(db, a, [a.teams.eng.id]);
    const base = {
      workspaceId: a.workspaceId,
      teamId: a.teams.eng.id,
      title: 'Spec',
      createdBy: a.members.owner.id,
      updatedBy: a.members.owner.id,
    };
    await expect(
      outcome(db.orm.insert(document).values({ ...base, projectId: projectOfB.id })),
    ).resolves.toBe('23503');
    await expect(
      outcome(db.orm.insert(document).values({ ...base, projectId: projectOfA.id })),
    ).resolves.toBe('inserted');
  });

  it('a project update and an initiative row follow their parents', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    const p = await makeProject(db, a, [a.teams.eng.id]);
    await expect(
      outcome(
        db.orm.insert(projectUpdate).values({
          workspaceId: a.workspaceId,
          projectId: p.id,
          authorId: b.members.owner.id,
          health: 'on_track',
          body: 'Fine',
        }),
      ),
    ).resolves.toBe('23503');
    const [first] = await db.orm
      .insert(initiative)
      .values({ workspaceId: a.workspaceId, name: 'Q1' })
      .returning();
    const [foreign] = await db.orm
      .insert(initiative)
      .values({ workspaceId: b.workspaceId, name: 'Q1' })
      .returning();
    if (!first || !foreign) throw new Error('initiative insert returned no row');
    await expect(
      outcome(
        db.orm
          .insert(initiativeProject)
          .values({ workspaceId: a.workspaceId, initiativeId: foreign.id, projectId: p.id }),
      ),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        db.orm
          .insert(initiativeProject)
          .values({ workspaceId: a.workspaceId, initiativeId: first.id, projectId: p.id }),
      ),
    ).resolves.toBe('inserted');
  });

  it('project_member rows need a member of the same workspace', async () => {
    const db = getDb();
    const a = await createWorkspaceFixture(db.orm);
    const b = await createWorkspaceFixture(db.orm);
    const p = await makeProject(db, a, [a.teams.eng.id]);
    await expect(
      outcome(
        db.orm
          .insert(projectMember)
          .values({ workspaceId: a.workspaceId, projectId: p.id, memberId: b.members.member.id }),
      ),
    ).resolves.toBe('23503');
  });

  it('every new table has workspace_id', async () => {
    const db = getDb();
    const { rows } = await db.pool.query<{ table_name: string }>(
      `select t.table_name from information_schema.tables t
        where t.table_schema = 'public' and t.table_name = any($1::text[])
          and not exists (select 1 from information_schema.columns c
                           where c.table_schema = 'public' and c.table_name = t.table_name and c.column_name = 'workspace_id')`,
      [
        [
          'cycle',
          'cycle_day',
          'project',
          'project_team',
          'project_member',
          'project_milestone',
          'project_update',
          'initiative',
          'initiative_project',
        ],
      ],
    );
    expect(rows).toEqual([]);
  });
});

describe.skipIf(!databaseUrl)('handoff file table (Postgres)', () => {
  const getDb = useSharedDatabase();
  const outcome = (p: PromiseLike<unknown>) =>
    Promise.resolve(p).then(
      () => 'inserted',
      (error) => pgErrorCode(error),
    );
  const handoffOf = async (orm: Db['orm'], f: WorkspaceFixture) => {
    const [h] = await orm
      .insert(handoff)
      .values({
        workspaceId: f.workspaceId,
        number: 1,
        senderId: f.members.owner.id,
        title: 'Files',
        body: '',
        releaseAt: new Date(Date.now() + 60_000),
      })
      .returning();
    return h?.id ?? '';
  };
  const ATTACHED = { status: 'ready' as const, readyAt: new Date() };
  const file = (
    f: WorkspaceFixture,
    over: Partial<typeof handoffAttachment.$inferInsert> = {},
  ) => ({
    workspaceId: f.workspaceId,
    uploaderId: f.members.owner.id,
    path: 'a/b.txt',
    pathKey: 'a/b.txt',
    sizeBytes: 10,
    storageKey: `w/${crypto.randomUUID()}`,
    ...over,
  });

  it('a null handoff_id row is allowed while pending, and two staged files may share a path', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    await expect(outcome(orm.insert(handoffAttachment).values(file(f)))).resolves.toBe('inserted');
    await expect(outcome(orm.insert(handoffAttachment).values(file(f)))).resolves.toBe('inserted');
  });

  it('a folded path is unique per handoff and free across handoffs', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const id = await handoffOf(orm, f);
    await orm.insert(handoffAttachment).values(file(f, { handoffId: id, ...ATTACHED }));
    await expect(
      outcome(orm.insert(handoffAttachment).values(file(f, { handoffId: id, ...ATTACHED }))),
    ).resolves.toBe('23505');
    await expect(
      outcome(
        orm
          .insert(handoffAttachment)
          .values(file(f, { handoffId: id, path: 'a/c.txt', pathKey: 'a/c.txt', ...ATTACHED })),
      ),
    ).resolves.toBe('inserted');
  });

  it('size stays within 1 byte and 5 GiB, the path within 1..500 characters', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const put = (over: Partial<typeof handoffAttachment.$inferInsert>) =>
      outcome(orm.insert(handoffAttachment).values(file(f, over)));
    await expect(put({ sizeBytes: 5_368_709_120 })).resolves.toBe('inserted');
    await expect(put({ sizeBytes: 5_368_709_121 })).resolves.toBe('23514');
    await expect(put({ sizeBytes: 0 })).resolves.toBe('23514');
    await expect(put({ path: 'p'.repeat(500) })).resolves.toBe('inserted');
    await expect(put({ path: 'p'.repeat(501) })).resolves.toBe('23514');
    await expect(put({ path: '' })).resolves.toBe('23514');
  });

  it('the type is octet-stream, the status is known and ready_at follows it', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const put = (over: Partial<typeof handoffAttachment.$inferInsert>) =>
      outcome(orm.insert(handoffAttachment).values(file(f, over)));
    await expect(put({ contentType: 'text/html' })).resolves.toBe('23514');
    await expect(put({ status: 'uploaded' as 'ready' })).resolves.toBe('23514');
    await expect(put({ status: 'ready' })).resolves.toBe('23514');
    await expect(put({ readyAt: new Date() })).resolves.toBe('23514');
    await expect(put({ status: 'ready', readyAt: new Date() })).resolves.toBe('inserted');
  });

  it('only a ready file can be attached to a handoff', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const id = await handoffOf(orm, f);
    await expect(
      outcome(orm.insert(handoffAttachment).values(file(f, { handoffId: id }))),
    ).resolves.toBe('23514');
    await expect(
      outcome(orm.insert(handoffAttachment).values(file(f, { handoffId: id, ...ATTACHED }))),
    ).resolves.toBe('inserted');
  });

  it('storage keys are unique and an uploader or handoff of another workspace is refused', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    const first = file(a);
    await orm.insert(handoffAttachment).values(first);
    await expect(
      outcome(orm.insert(handoffAttachment).values(file(a, { storageKey: first.storageKey }))),
    ).resolves.toBe('23505');
    await expect(
      outcome(orm.insert(handoffAttachment).values(file(a, { uploaderId: b.members.owner.id }))),
    ).resolves.toBe('23503');
    const foreign = await handoffOf(orm, b);
    await expect(
      outcome(orm.insert(handoffAttachment).values(file(a, { handoffId: foreign, ...ATTACHED }))),
    ).resolves.toBe('23503');
  });

  it('deleting a handoff deletes its file rows', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const id = await handoffOf(orm, f);
    await orm.insert(handoffAttachment).values(file(f, { handoffId: id, ...ATTACHED }));
    await orm.delete(handoff).where(eq(handoff.id, id));
    expect(
      await orm.select().from(handoffAttachment).where(eq(handoffAttachment.handoffId, id)),
    ).toEqual([]);
  });
});

// Notifications are rows made by the consumer of the outbox. The database holds what makes that safe to repeat and to
// clean up: one row per (recipient, dedupe key), cascades from the objects they point at, one preference per kind and
// one cursor per workspace.
describe.skipIf(!databaseUrl)('notification tables (Postgres)', () => {
  const getDb = useSharedDatabase();

  const base = (f: WorkspaceFixture, over: Record<string, unknown> = {}) => ({
    workspaceId: f.workspaceId,
    recipientId: f.members.member.id,
    kind: 'mention',
    dedupeKey: 'comment:1:mention',
    ...over,
  });
  const outcome = (p: PromiseLike<unknown>) =>
    Promise.resolve(p).then(
      () => 'inserted',
      (error) => pgErrorCode(error),
    );

  it('a dedupe key is unique per recipient, not across recipients', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    await orm.insert(notification).values(base(f));
    await expect(outcome(orm.insert(notification).values(base(f)))).resolves.toBe('23505');
    await expect(
      outcome(orm.insert(notification).values(base(f, { recipientId: f.members.admin.id }))),
    ).resolves.toBe('inserted');
    await expect(
      outcome(orm.insert(notification).values(base(f, { dedupeKey: 'comment:2:mention' }))),
    ).resolves.toBe('inserted');
  });

  it('a new notification is unread and not archived, with an empty data object', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [row] = await orm.insert(notification).values(base(f)).returning();
    expect(row?.readAt).toBeNull();
    expect(row?.archivedAt).toBeNull();
    expect(row?.actorId).toBeNull();
    expect(row?.data).toEqual({});
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it('a recipient, an actor, an issue and a handoff must belong to the same workspace', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    const [foreignHandoff] = await orm
      .insert(handoff)
      .values({
        workspaceId: b.workspaceId,
        number: 1,
        senderId: b.members.owner.id,
        title: 'Elsewhere',
        body: '',
        releaseAt: new Date(),
      })
      .returning();
    await expect(
      outcome(orm.insert(notification).values(base(a, { recipientId: b.members.member.id }))),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        orm.insert(notification).values(base(a, { dedupeKey: 'k2', actorId: b.members.member.id })),
      ),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        orm.insert(notification).values(base(a, { dedupeKey: 'k3', issueId: b.issues.eng[0]?.id })),
      ),
    ).resolves.toBe('23503');
    await expect(
      outcome(
        orm
          .insert(notification)
          .values(base(a, { dedupeKey: 'k4', handoffId: foreignHandoff?.id })),
      ),
    ).resolves.toBe('23503');
  });

  it('deleting an issue deletes the notifications about it and leaves the others', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const target = f.issues.eng[0]?.id ?? '';
    await orm
      .insert(notification)
      .values([base(f, { dedupeKey: 'a', issueId: target }), base(f, { dedupeKey: 'b' })]);
    await orm.delete(issue).where(eq(issue.id, target));
    const left = await orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, f.workspaceId));
    expect(left.map((row) => row.dedupeKey)).toEqual(['b']);
  });

  it('deleting a handoff deletes the notifications about it', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [h] = await orm
      .insert(handoff)
      .values({
        workspaceId: f.workspaceId,
        number: 1,
        senderId: f.members.owner.id,
        title: 'Hand over',
        body: '',
        releaseAt: new Date(),
      })
      .returning();
    await orm
      .insert(notification)
      .values([base(f, { dedupeKey: 'a', handoffId: h?.id }), base(f, { dedupeKey: 'b' })]);
    await orm.delete(handoff).where(eq(handoff.id, h?.id ?? ''));
    const left = await orm
      .select()
      .from(notification)
      .where(eq(notification.workspaceId, f.workspaceId));
    expect(left.map((row) => row.dedupeKey)).toEqual(['b']);
  });

  it('a preference is unique per member and kind', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const row = {
      workspaceId: f.workspaceId,
      memberId: f.members.member.id,
      kind: 'mention',
      inApp: true,
      email: false,
    };
    await orm.insert(notificationPreference).values(row);
    await expect(outcome(orm.insert(notificationPreference).values(row))).resolves.toBe('23505');
    await expect(
      outcome(orm.insert(notificationPreference).values({ ...row, kind: 'assigned' })),
    ).resolves.toBe('inserted');
    await expect(
      outcome(orm.insert(notificationPreference).values({ ...row, memberId: f.members.admin.id })),
    ).resolves.toBe('inserted');
  });

  it('a preference cannot name a member of another workspace', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    await expect(
      outcome(
        orm.insert(notificationPreference).values({
          workspaceId: a.workspaceId,
          memberId: b.members.member.id,
          kind: 'mention',
          inApp: true,
          email: true,
        }),
      ),
    ).resolves.toBe('23503');
  });

  it('the cursor is one row per workspace and starts at zero', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [row] = await orm
      .insert(notificationCursor)
      .values({ workspaceId: f.workspaceId })
      .returning();
    expect(row?.lastSeq).toBe(0);
    await expect(
      outcome(orm.insert(notificationCursor).values({ workspaceId: f.workspaceId, lastSeq: 5 })),
    ).resolves.toBe('23505');
  });

  it('keeps workspace_id on the notification tables', async () => {
    const { pool } = getDb();
    const { rows } = await pool.query(
      `select t.table_name from information_schema.tables t
        where t.table_schema = 'public' and t.table_name = any($1::text[])
          and not exists (select 1 from information_schema.columns c
                           where c.table_schema = 'public' and c.table_name = t.table_name and c.column_name = 'workspace_id')`,
      [['notification', 'notification_preference', 'notification_cursor']],
    );
    expect(rows).toEqual([]);
  });
});

// The email queue holds a pointer to a notification and nothing else: no address, no subject, no text. The dispatcher reads
// the member and renders at send time, so a changed address or language applies and a deactivated member's mail is dropped.
describe.skipIf(!databaseUrl)('email queue table (Postgres)', () => {
  const getDb = useSharedDatabase();

  const outcome = (p: PromiseLike<unknown>) =>
    Promise.resolve(p).then(
      () => 'inserted',
      (error) => pgErrorCode(error),
    );
  const notify = async (
    orm: Db['orm'],
    f: WorkspaceFixture,
    over: Record<string, unknown> = {},
  ) => {
    const [row] = await orm
      .insert(notification)
      .values({
        workspaceId: f.workspaceId,
        recipientId: f.members.member.id,
        kind: 'mention',
        dedupeKey: `k-${randomUUID()}`,
        ...over,
      })
      .returning();
    if (!row) throw new Error('no notification');
    return row;
  };
  const queued = (f: WorkspaceFixture, n: { id: string }, over: Record<string, unknown> = {}) => ({
    workspaceId: f.workspaceId,
    notificationId: n.id,
    recipientId: f.members.member.id,
    ...over,
  });

  it('there is one email row per notification', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const n = await notify(orm, f);
    await orm.insert(emailOutbox).values(queued(f, n));
    await expect(outcome(orm.insert(emailOutbox).values(queued(f, n)))).resolves.toBe('23505');
    const other = await notify(orm, f);
    await expect(outcome(orm.insert(emailOutbox).values(queued(f, other)))).resolves.toBe(
      'inserted',
    );
  });

  it('a new row is pending, with no attempt, no send time and no error', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const [row] = await orm
      .insert(emailOutbox)
      .values(queued(f, await notify(orm, f)))
      .returning();
    expect(row?.status).toBe('pending');
    expect(row?.attempts).toBe(0);
    expect(row?.sentAt).toBeNull();
    expect(row?.lastErrorCode).toBeNull();
    expect(row?.nextAttemptAt).toBeInstanceOf(Date);
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it('the row goes when its notification goes (a deleted issue or handoff leaves no mail)', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    const target = f.issues.eng[0]?.id ?? '';
    const gone = await notify(orm, f, { issueId: target });
    const kept = await notify(orm, f);
    await orm.insert(emailOutbox).values([queued(f, gone), queued(f, kept)]);
    await orm.delete(issue).where(eq(issue.id, target));
    const left = await orm
      .select()
      .from(emailOutbox)
      .where(eq(emailOutbox.workspaceId, f.workspaceId));
    expect(left.map((row) => row.notificationId)).toEqual([kept.id]);
  });

  it('a status other than pending, sent or failed is refused, and so is a negative attempt count', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    await expect(
      outcome(
        orm.insert(emailOutbox).values(queued(f, await notify(orm, f), { status: 'sending' })),
      ),
    ).resolves.toBe('22P02');
    await expect(
      outcome(orm.insert(emailOutbox).values(queued(f, await notify(orm, f), { attempts: -1 }))),
    ).resolves.toBe('23514');
    for (const status of ['pending', 'sent', 'failed']) {
      await expect(
        outcome(orm.insert(emailOutbox).values(queued(f, await notify(orm, f), { status }))),
      ).resolves.toBe('inserted');
    }
  });

  it('the recipient must belong to the same workspace as the row', async () => {
    const { orm } = getDb();
    const a = await createWorkspaceFixture(orm);
    const b = await createWorkspaceFixture(orm);
    const n = await notify(orm, a);
    await expect(
      outcome(orm.insert(emailOutbox).values(queued(a, n, { recipientId: b.members.member.id }))),
    ).resolves.toBe('23503');
  });

  it('holds no address, subject or text: the only text column is the error code', async () => {
    const { pool } = getDb();
    const { rows } = await pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'email_outbox'
          and data_type in ('text', 'character varying', 'character', 'json', 'jsonb', 'bytea')
        order by column_name`,
    );
    expect(rows.map((row) => row.column_name)).toEqual(['last_error_code']);
  });

  it('the error code is short, so it cannot hold a message', async () => {
    const { orm } = getDb();
    const f = await createWorkspaceFixture(orm);
    await expect(
      outcome(
        orm
          .insert(emailOutbox)
          .values(queued(f, await notify(orm, f), { lastErrorCode: 'x'.repeat(65) })),
      ),
    ).resolves.toBe('23514');
    await expect(
      outcome(
        orm
          .insert(emailOutbox)
          .values(queued(f, await notify(orm, f), { lastErrorCode: 'ECONNREFUSED' })),
      ),
    ).resolves.toBe('inserted');
  });

  it('the pending queue is read through a partial index on the next attempt', async () => {
    const { pool } = getDb();
    const { rows } = await pool.query<{ indexdef: string }>(
      `select indexdef from pg_indexes where tablename = 'email_outbox'`,
    );
    expect(rows.some((r) => /next_attempt_at/.test(r.indexdef) && /pending/.test(r.indexdef))).toBe(
      true,
    );
  });

  it('keeps workspace_id on the email queue', async () => {
    const { pool } = getDb();
    const { rows } = await pool.query(
      `select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'email_outbox' and column_name = 'workspace_id'`,
    );
    expect(rows).toHaveLength(1);
  });
});
