import { importItem } from '@torch/shared/db/schema';
import type { ImportOptions } from '@torch/shared/import-access';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { contextFor, prepareWorkspace, useFileHosts } from '../../test/linear/plan-run.ts';
import { type Staged, stageSmallWorld } from '../../test/linear/staged.ts';
import { useSharedDatabase } from '../../test/shared-database.ts';
import { loadMapContext } from '../context-load.ts';
import { importedId } from '../ids.ts';
import { mapItem } from '../map/index.ts';
import { sha256Hex } from '../map/text.ts';
import type { SourceItem } from '../map/types.ts';
import { forgetTextLookups, freeingTextLookups, textLookupsHeld, textOfStaged } from './text-of.ts';

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)('the text kept as a file', () => {
  const database = useSharedDatabase();
  afterEach(() => forgetTextLookups());

  async function world() {
    const db = database();
    const staged: Staged = await stageSmallWorld(db);
    await prepareWorkspace(db.orm, staged);
    useFileHosts(staged.fileHosts);
    const options: ImportOptions = {
      teamIds: [...new Set(staged.items.filter((i) => i.kind === 'team').map((i) => i.externalId))],
      privateTeamIds: [],
      emailOverrides: {},
      workspaceDocumentsTeamId: null,
      conflicts: 'keep_local',
      confirmExposure: false,
    };
    const pc = await contextFor(db.orm, staged.run.runId, options);
    return { db, staged, pc };
  }

  /** What the mapping says it kept as a file: every `text:` name with the owner it is made for. */
  async function kept(w: Awaited<ReturnType<typeof world>>) {
    const { map } = await loadMapContext(w.pc, 500);
    const out: { ownerType: string; ownerId: string; sourceKey: string }[] = [];
    const staged = await w.db.orm
      .select()
      .from(importItem)
      .where(eq(importItem.runId, w.staged.run.runId));
    for (const row of staged) {
      const item = { ...row, payload: row.payload } as unknown as SourceItem & { kind: string };
      if (row.kind !== 'issue' && row.kind !== 'comment') continue;
      const mapped = mapItem(row.kind, item, map);
      if (!mapped || 'skip' in mapped) continue;
      for (const f of mapped.files)
        if (f.sourceKey.startsWith('text:'))
          out.push({ ownerType: f.ownerType, ownerId: f.ownerId, sourceKey: f.sourceKey });
    }
    return out;
  }

  it('hands back, for every text the mapping kept as a file, a text whose hash is the name of the file', async () => {
    const w = await world();
    const rows = await kept(w);
    // The long comment of the small world.
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      const text = await textOfStaged(row, w.pc);
      expect(text, row.sourceKey).not.toBeNull();
      expect(`text:${sha256Hex(text as string)}`).toBe(row.sourceKey);
      expect((text as string).length).toBeGreaterThan(20_000 - 1);
    }
  });

  it('a name that matches nothing, an owner that is not staged, and a name that is not a text are not found', async () => {
    const w = await world();
    const [row] = await kept(w);
    if (!row) throw new Error('no kept text');
    expect(await textOfStaged({ ...row, sourceKey: `text:${'0'.repeat(64)}` }, w.pc)).toBeNull();
    expect(await textOfStaged({ ...row, ownerId: crypto.randomUUID() }, w.pc)).toBeNull();
    expect(
      await textOfStaged({ ...row, sourceKey: 'https://example.test/x.png' }, w.pc),
    ).toBeNull();
    expect(await textOfStaged({ ...row, ownerType: 'team' }, w.pc)).toBeNull();
  });

  it('the text of another object is never handed back for the name of this one', async () => {
    const w = await world();
    const [first] = await kept(w);
    const [source] = await w.db.orm
      .select()
      .from(importItem)
      .where(
        and(
          eq(importItem.runId, w.staged.run.runId),
          eq(importItem.kind, 'comment'),
          eq(importItem.externalId, 'cmt-long'),
        ),
      );
    if (!first || !source) throw new Error('the long comment is missing');
    // A second long comment, on the same issue, with another text.
    const { seq: _seq, ...copy } = source;
    await w.db.orm.insert(importItem).values({
      ...copy,
      externalId: 'cmt-long-twin',
      payload: {
        ...(source.payload as Record<string, unknown>),
        body: `twin ${'zz '.repeat(9_000)}`,
      },
    });
    forgetTextLookups();
    const rows = await kept(w);
    expect(rows).toHaveLength(2);
    const [a, b] = rows;
    if (!a || !b) throw new Error('two expected');
    for (const row of rows) {
      const text = await textOfStaged(row, w.pc);
      expect(`text:${sha256Hex(text as string)}`).toBe(row.sourceKey);
    }
    // One issue holds both: each name finds its own text, and a name of the other kind of text finds none.
    expect(
      await textOfStaged({ ...a, sourceKey: `text:${sha256Hex('something else')}` }, w.pc),
    ).toBeNull();
  });

  it('looks only among the objects of its own run', async () => {
    const w = await world();
    const rows = await kept(w);
    const [row] = rows;
    if (!row) throw new Error('none');
    await w.db.orm
      .delete(importItem)
      .where(and(eq(importItem.runId, w.staged.run.runId), eq(importItem.kind, 'comment')));
    await w.db.orm
      .delete(importItem)
      .where(and(eq(importItem.runId, w.staged.run.runId), eq(importItem.kind, 'issue')));
    forgetTextLookups();
    expect(await textOfStaged(row, w.pc)).toBeNull();
    expect(importedId(w.pc.run.workspaceId, 'issue', 'x')).toBeTruthy();
  });

  it('the lookups of a run are freed when the files step ends, however it ends', async () => {
    const w = await world();
    const [row] = await kept(w);
    if (!row) throw new Error('no kept text');
    for (const how of ['done', 'stopped', 'failed'] as const) {
      expect(await textOfStaged(row, w.pc)).not.toBeNull();
      expect(textLookupsHeld()).toBe(true);
      const step = freeingTextLookups(async () => {
        if (how === 'failed') throw new Error('boom');
        if (how === 'stopped') throw new DOMException('stopped', 'AbortError');
      });
      await step(w.pc).catch(() => {});
      expect(textLookupsHeld(), how).toBe(false);
    }
  });
});
