// The name of the connected client ("via Example client") is written next to `client` on every activity row and event
// a call makes, and only for a connected client: a web call writes null.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { event, handoff, issueActivity } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createComment } from '../comments/service.ts';
import { sendHandoff } from '../handoffs/send.ts';
import { setRecipientStatus } from '../handoffs/status.ts';
import { createIssue } from '../issues/create-issue.ts';
import { updateIssue } from '../issues/update-issue.ts';
import { type ClientActor, loadClientActor } from '../permissions/load-actor.ts';
import { createProject } from '../projects/service.ts';
import { postUpdate } from '../projects/updates.ts';
import { createWorkspaceFixture } from '../test/fixtures.ts';
import { makeIssue, type Who, actorOf as webActorOf } from '../test/issue-helpers.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[activity/client-name.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

const NAME = 'Example client';

describe.skipIf(!databaseUrl)('the client name on activity rows and events', () => {
  const getDb = useSharedDatabase();

  async function setup() {
    const db = getDb();
    const f = await createWorkspaceFixture(db.orm);
    const mcp = async (who: Who, clientName: string | null = NAME): Promise<ClientActor> => {
      const actor = await loadClientActor(db.orm, f.workspaceId, f.members[who].id, 'mcp');
      if (!actor) throw new Error(`no actor for ${who}`);
      return clientName === null ? actor : { ...actor, clientName };
    };
    const rows = async (subjectId: string) => ({
      activity: await db.orm
        .select()
        .from(issueActivity)
        .where(
          and(eq(issueActivity.workspaceId, f.workspaceId), eq(issueActivity.issueId, subjectId)),
        ),
      events: await db.orm
        .select()
        .from(event)
        .where(and(eq(event.workspaceId, f.workspaceId), eq(event.subjectId, subjectId))),
    });
    return { db, f, mcp, rows };
  }

  it("an mcp actor's client name reaches the activity row and the event row of an issue created", async () => {
    const { db, f, mcp, rows } = await setup();

    const made = await createIssue(db.orm, await mcp('member'), {
      teamId: f.teams.eng.id,
      title: 'Made by a connected client',
    });
    if (!made.ok) throw new Error(`refused: ${made.error.code}`);

    const { activity, events } = await rows(made.body.issue.id);
    expect(activity.length).toBeGreaterThan(0);
    expect(events.length).toBeGreaterThan(0);
    for (const row of [...activity, ...events]) {
      expect(row.client).toBe('mcp');
      expect(row.clientName).toBe(NAME);
    }
  });

  it('an issue update keeps the name on its rows', async () => {
    const { db, f, mcp, rows } = await setup();
    const issue = await makeIssue(db, f, f.teams.eng.id, 'Before');

    const updated = await updateIssue(db.orm, await mcp('member'), issue.id, { title: 'After' });
    if (!updated.ok) throw new Error(`refused: ${JSON.stringify(updated)}`);

    const { activity, events } = await rows(issue.id);
    const mcpActivity = activity.filter((row) => row.client === 'mcp');
    const mcpEvents = events.filter((row) => row.client === 'mcp');
    expect(mcpActivity.length).toBeGreaterThan(0);
    expect(mcpEvents.length).toBeGreaterThan(0);
    for (const row of [...mcpActivity, ...mcpEvents]) expect(row.clientName).toBe(NAME);
    // The rows the web made when the issue was created have no name.
    for (const row of [...activity, ...events].filter((r) => r.client === 'web')) {
      expect(row.clientName).toBeNull();
    }
  });

  it('a comment event carries the name', async () => {
    const { db, f, mcp, rows } = await setup();
    const issue = await makeIssue(db, f, f.teams.eng.id, 'Talk');

    const commented = await createComment(db.orm, await mcp('member'), issue.id, { body: 'Hello' });
    if (!commented.ok) throw new Error('comment refused');

    const { events } = await rows(commented.value.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ client: 'mcp', clientName: NAME, type: 'comment.created' });
  });

  it('a project update post carries the name', async () => {
    const { db, f, mcp } = await setup();
    const project = await createProject(db.orm, await webActorOf(db, f, 'owner'), {
      name: 'Launch',
      teamIds: [f.teams.eng.id],
    });
    if (!project.ok) throw new Error('project refused');

    const posted = await postUpdate(db.orm, await mcp('member'), project.value.id, {
      health: 'on_track',
      body: 'Going well',
    });
    if (!posted.ok) throw new Error(`refused: ${posted.code}`);

    const rowsOfProject = await db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, f.workspaceId), eq(event.subjectId, project.value.id)));
    const fromMcp = rowsOfProject.filter((row) => row.client === 'mcp');
    expect(fromMcp.length).toBeGreaterThan(0);
    for (const row of fromMcp) expect(row.clientName).toBe(NAME);
    expect(rowsOfProject.find((row) => row.type === 'project.created')?.clientName).toBeNull();
  });

  it('a handoff event written by a connected client carries the name', async () => {
    const { db, f, mcp } = await setup();
    const sender = await webActorOf(db, f, 'owner');
    const sent = await sendHandoff(
      db.orm,
      sender,
      { title: 'Please look', body: 'Body', recipientIds: [f.members.member.id] },
      // Sent long ago: the undo window is over and the handoff is released.
      { idempotencyKey: 'client-name-1', now: () => new Date(Date.now() - 120_000) },
    );
    if (!sent.ok) throw new Error('handoff refused');
    const id = sent.value.id;
    await db.orm.update(handoff).set({ releasedAt: new Date() }).where(eq(handoff.id, id));

    const status = await setRecipientStatus(db.orm, await mcp('member'), id, 'working');
    if (!status.ok) throw new Error(`status refused: ${JSON.stringify(status)}`);

    const rows = await db.orm
      .select()
      .from(event)
      .where(and(eq(event.workspaceId, f.workspaceId), eq(event.subjectId, id)));
    const changed = rows.find((row) => row.type === 'handoff.recipient_status_changed');
    expect(changed).toMatchObject({ client: 'mcp', clientName: NAME });
  });

  it('a web actor writes null', async () => {
    const { db, f, rows } = await setup();

    const made = await createIssue(db.orm, await webActorOf(db, f, 'member'), {
      teamId: f.teams.eng.id,
      title: 'Made in the browser',
    });
    if (!made.ok) throw new Error('refused');

    const { activity, events } = await rows(made.body.issue.id);
    for (const row of [...activity, ...events]) expect(row.clientName).toBeNull();
  });

  it('a name set on a call that is not from a connected client is never written', async () => {
    const { db, f, rows } = await setup();
    const web = await webActorOf(db, f, 'member');

    const made = await createIssue(
      db.orm,
      { ...web, clientName: 'Sneaky' },
      {
        teamId: f.teams.eng.id,
        title: 'Not mcp',
      },
    );
    if (!made.ok) throw new Error('refused');

    const { activity, events } = await rows(made.body.issue.id);
    for (const row of [...activity, ...events]) expect(row.clientName).toBeNull();
  });

  it('an mcp actor with no name writes null, not a made-up one', async () => {
    const { db, f, mcp, rows } = await setup();

    const made = await createIssue(db.orm, await mcp('member', null), {
      teamId: f.teams.eng.id,
      title: 'No name',
    });
    if (!made.ok) throw new Error('refused');

    const { activity, events } = await rows(made.body.issue.id);
    for (const row of [...activity, ...events]) expect(row.clientName).toBeNull();
  });
});

describe('every writer of event and issue_activity passes clientName', () => {
  const root = join(import.meta.dirname, '..');
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return path.endsWith('.ts') && !path.endsWith('.test.ts') && !path.includes('/test/')
        ? [path]
        : [];
    });
  const INSERT = /\.insert\((?:schema\.)?(event|issueActivity)\)/g;

  it('finds the writers it is meant to guard', () => {
    const writers = sources(root).filter((path) => INSERT.test(readFileSync(path, 'utf8')));
    INSERT.lastIndex = 0;
    const names = writers.map((path) => path.slice(root.length + 1));
    for (const expected of [
      'activity/record.ts',
      'comments/events.ts',
      'handoffs/events.ts',
      'projects/events.ts',
      'cycles/events.ts',
    ]) {
      expect(names, expected).toContain(expected);
    }
  });

  it('every file that inserts into them names clientName in the rows it writes', () => {
    const missing: string[] = [];
    for (const path of sources(root)) {
      const text = readFileSync(path, 'utf8');
      const inserts = text.match(INSERT)?.length ?? 0;
      if (inserts === 0) continue;
      // Each insert is preceded, in the same file, by a row that names the column; count them, one per writer.
      const named = text.match(/clientName:/g)?.length ?? 0;
      if (named < 1 || (path.endsWith('record.ts') && named < 2)) missing.push(path);
    }
    expect(missing).toEqual([]);
  });

  it('a writer that inserts without naming clientName is caught', () => {
    const text = 'await tx.insert(event).values({ client: actor.client });';
    expect(text.match(INSERT)?.length).toBe(1);
    expect(text.match(/clientName:/g)?.length ?? 0).toBe(0);
  });
});
