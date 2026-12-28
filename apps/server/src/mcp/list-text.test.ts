// The size of one answer: a list shares a total among its long texts and says where each whole one is; the tool that
// reads one object gives it whole. Measured on the heaviest list there is, a full cycle of long descriptions.
import type { Client } from '@modelcontextprotocol/client';
import { LIST_TEXT_TOTAL } from '@torch/mcp';
import { issue, project } from '@torch/shared/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeStorage } from '../files/fake-storage.ts';
import { releaseDue } from '../handoffs/release.ts';
import { postUpdate } from '../projects/updates.ts';
import { createAuthTestApp } from '../test/auth-app.ts';
import { actorOf } from '../test/issue-helpers.ts';
import { callTool, connectMcp } from '../test/mcp.ts';
import { type McpWorld, seedMcpWorld } from '../test/mcp-fixtures.ts';
import { useSharedDatabase } from '../test/shared-database.ts';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.warn(
    '[mcp/list-text.test] SKIPPED: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait` and set DATABASE_URL (see .env.example).',
  );
}

const LONG = `Invented. ${'words '.repeat(1500)}END`;
const CUT = (share: number, tool: string) =>
  `${LONG.slice(0, share)}… [cut: ${tool} has the whole text]`;
const UPDATE = 'u'.repeat(20_000);
const HANDOFFS = 20;
/** The most one list answer may weigh, as the data a client reads (the protocol carries it twice). */
const MOST_BYTES = 250_000;

describe.skipIf(!databaseUrl)('long texts in the answers of the tools', () => {
  const getDb = useSharedDatabase();
  let world: McpWorld;
  let client: Client;
  let handoffRef = '';
  const projects = () => [
    world.projects.public.id,
    world.projects.private.id,
    world.projects.shared.id,
  ];

  async function get(tool: string, args: Record<string, unknown>) {
    const answer = await callTool(client, tool, args);
    expect(answer.isError, JSON.stringify(answer.data)).toBe(false);
    // biome-ignore lint/suspicious/noExplicitAny: a test reads fields of an answer it has just shaped.
    return answer.data as Record<string, any>;
  }

  beforeAll(async () => {
    const db = getDb();
    world = await seedMcpWorld(db);
    const app = createAuthTestApp(db, { files: createFakeStorage() }).app;
    client = await connectMcp(app, world.people.member.secret);

    // A full cycle: 250 issues of the public team, each with a long description.
    const [model] = await db.orm.select().from(issue).where(eq(issue.id, world.issues.public.id));
    if (!model) throw new Error('setup: no issue');
    const { id: _id, ...rest } = model;
    await db.orm.insert(issue).values(
      Array.from({ length: 249 }, (_, n) => ({
        ...rest,
        number: 1000 + n,
        title: `Invented issue ${n}`,
        description: LONG,
        cycleId: world.cycles.public.id,
      })),
    );
    await db.orm
      .update(issue)
      .set({ description: LONG, cycleId: world.cycles.public.id })
      .where(inArray(issue.id, [world.issues.public.id]));

    // Three projects the person sees, each with a summary and a long update: six texts.
    const actor = await actorOf(db, world.w1, 'member', 'mcp');
    for (const id of projects()) {
      await db.orm.update(project).set({ summary: 'A short summary.' }).where(eq(project.id, id));
      const posted = await postUpdate(db.orm, actor, id, { health: 'on_track', body: UPDATE });
      if (!posted.ok) throw new Error(`setup: ${posted.code}`);
    }

    // Twenty long handoffs from the member to the owner.
    for (let n = 0; n < HANDOFFS; n += 1) {
      const sent = await get('handoff_send', {
        to: [world.people.owner.memberId],
        title: `A long one ${n}`,
        body: LONG,
      });
      handoffRef = sent.handoff.ref;
    }
    await releaseDue(db.orm, { now: () => new Date(Date.now() + 61_000) });
  }, 60_000);
  afterAll(async () => {
    await client?.close();
  });

  const issueLists: [string, () => Record<string, unknown>, 'items' | 'issues'][] = [
    ['issue_search', () => ({ team: 'eng', detail: true, limit: 100 }), 'items'],
    ['view_run', () => ({ view: world.views.shared, detail: true, limit: 100 }), 'items'],
    ['cycle_get', () => ({ cycle: world.cycles.public.id, detail: true }), 'issues'],
  ];
  for (const [tool, args, key] of issueLists) {
    it(`${tool}: the long descriptions share the total and the answer stays bounded`, async () => {
      const data = await get(tool, args());
      const long = (data[key] as { description: string }[]).filter((i) => i.description !== '');
      expect(long.length).toBeGreaterThan(90);
      const share = Math.floor(LIST_TEXT_TOTAL / long.length);
      for (const item of long) expect(item.description).toBe(CUT(share, 'issue_get'));
      expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(MOST_BYTES);
    });
  }

  it('the cycle of the measure is full', async () => {
    const data = await get('cycle_get', { cycle: world.cycles.public.id, detail: true });
    expect(data.issues).toHaveLength(250);
  });

  it('a short list shows its texts whole', async () => {
    const data = await get('issue_search', { team: 'eng', detail: true, limit: 10 });
    for (const item of data.items as { description: string }[]) {
      if (item.description !== '') expect(item.description).toBe(LONG);
    }
    expect((data.items as { description: string }[]).some((i) => i.description === LONG)).toBe(
      true,
    );
  });

  it('issue_get gives the whole description', async () => {
    expect((await get('issue_get', { ref: world.issues.public.id })).description).toBe(LONG);
  });

  it('project_list counts the summaries and the updates; project_get gives the whole one', async () => {
    const listed = await get('project_list', { detail: true, limit: 100 });
    expect(listed.items).toHaveLength(3);
    for (const item of listed.items) {
      expect(item.summary).toBe('A short summary.');
      // Six texts: had only the updates counted, each would have been whole.
      const share = Math.floor(LIST_TEXT_TOTAL / 6);
      expect(item.latestUpdate.body).toBe(
        `${UPDATE.slice(0, share)}… [cut: project_get has the whole text]`,
      );
    }
    const whole = await get('project_get', { project: world.projects.public.id });
    expect(whole.updates[0].body).toBe(UPDATE);
  });

  it('handoff_sent and handoff_inbox share the total; handoff_get gives the whole text', async () => {
    const owner = await connectMcp(
      createAuthTestApp(getDb(), { files: createFakeStorage() }).app,
      world.people.owner.secret,
    );
    const inbox = await callTool(owner, 'handoff_inbox', { detail: true, limit: 100 });
    const received = (inbox.data as { items: { body: string }[] }).items;
    await owner.close();
    const sent = await get('handoff_sent', { detail: true, limit: 100 });
    for (const items of [received, sent.items as { body: string }[]]) {
      const held = items.filter((item) => item.body !== '').length;
      expect(held).toBeGreaterThanOrEqual(HANDOFFS);
      const share = Math.floor(LIST_TEXT_TOTAL / held);
      const long = items.filter((item) => item.body.startsWith('Invented.'));
      expect(long).toHaveLength(HANDOFFS);
      for (const item of long) expect(item.body).toBe(CUT(share, 'handoff_get'));
    }
    expect((await get('handoff_get', { handoff: handoffRef })).handoff.body).toBe(LONG);
  });
});
