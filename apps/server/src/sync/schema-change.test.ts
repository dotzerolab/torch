// What a migration that adds columns does to the shapes a device already holds. Two things can happen to a device that
// still runs the earlier schema: the column list of a shape grows (the server now sends the planning columns of `issue`),
// and the table itself gains columns. In both cases the device must either keep reading correct rows or be told to start
// over (`must-refetch`); never an error, and never rows that carry more than the shape lists. This pins what the installed
// Electric does, on a scratch table (the real tables are shared with the other tests of the run).
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../db.ts';

const databaseUrl = process.env.DATABASE_URL;
const electricUrl = process.env.ELECTRIC_URL;
const electricSecret = process.env.ELECTRIC_SECRET ?? 'dev-electric-secret';

type Message = { value?: Record<string, unknown>; headers: Record<string, unknown> };

describe.skipIf(!databaseUrl || !electricUrl)('columns added to a shape or to its table', () => {
  let db: Db;
  let table: string;

  beforeEach(async () => {
    db = createDb(databaseUrl as string);
    table = `shape_probe_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await db.pool.query(
      `create table ${table} (id int primary key, title text not null, extra text)`,
    );
    await db.pool.query(`insert into ${table} values (1, 'one', 'more')`);
  });
  afterEach(async () => {
    await db.pool.query(`drop table if exists ${table}`);
    await db.close();
  });

  const read = (columns: string, params: Record<string, string>) =>
    fetch(
      `${electricUrl}/v1/shape?${new URLSearchParams({
        table,
        columns,
        secret: electricSecret,
        ...params,
      })}`,
    );
  const rowsOf = async (res: Response) =>
    ((await res.json()) as Message[]).filter((m) => m.value).map((m) => m.value);

  it('a device holding the handle of the shorter column list is told to start over, and a fresh read has the longer one', async () => {
    const first = await read('id,title', { offset: '-1' });
    expect(first.status).toBe(200);
    expect(await rowsOf(first)).toEqual([{ id: '1', title: 'one' }]);
    const handle = first.headers.get('electric-handle') as string;
    const offset = first.headers.get('electric-offset') as string;
    expect(handle).toBeTruthy();
    expect((await read('id,title', { offset, handle })).status).toBe(200);

    // The same table, the same rows, one more column in the list: another shape, so the old handle is not known to it.
    const grown = await read('id,title,extra', { offset, handle });
    expect(grown.status).toBe(409);
    expect(await grown.json()).toEqual([{ headers: { control: 'must-refetch' } }]);
    expect(grown.headers.get('electric-handle')).not.toBe(handle);

    const fresh = await read('id,title,extra', { offset: '-1' });
    expect(fresh.status).toBe(200);
    expect(await rowsOf(fresh)).toEqual([{ id: '1', title: 'one', extra: 'more' }]);
  }, 30_000);

  it('a column added to the table never reaches a shape that does not list it: the old handle answers or is ended, a fresh read is unchanged', async () => {
    const first = await read('id,title', { offset: '-1' });
    const handle = first.headers.get('electric-handle') as string;
    const offset = first.headers.get('electric-offset') as string;
    await first.text();

    await db.pool.query(`alter table ${table} add column planning_probe uuid`);

    // Electric notices a changed table on its next pass over the schema (within a minute), so the old handle either still
    // answers or is ended with a new one; it never fails.
    const resumed = await read('id,title', { offset, handle });
    expect([200, 409]).toContain(resumed.status);
    if (resumed.status === 409) {
      expect(await resumed.json()).toEqual([{ headers: { control: 'must-refetch' } }]);
    } else {
      expect(resumed.headers.get('electric-handle')).toBe(handle);
    }

    const fresh = await read('id,title', { offset: '-1' });
    expect(fresh.status).toBe(200);
    expect(await rowsOf(fresh)).toEqual([{ id: '1', title: 'one' }]);
  }, 30_000);
});
