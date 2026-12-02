import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api.ts';
import { applyBulk, MAX_BULK } from './bulk.ts';

const ids = (count: number) => Array.from({ length: count }, (_, i) => `i${i + 1}`);

describe('applyBulk', () => {
  it('bulk sends one PATCH per issue in order', async () => {
    const order: string[] = [];
    const send = vi.fn(async (id: string, _patch: unknown) => {
      order.push(id);
    });

    const result = await applyBulk(ids(5), { priority: 1 }, send);

    expect(order).toEqual(['i1', 'i2', 'i3', 'i4', 'i5']);
    expect(send).toHaveBeenCalledTimes(5);
    for (const call of send.mock.calls) expect(call[1]).toEqual({ priority: 1 });
    expect(result).toEqual({ ok: 5, failed: [] });
  });

  it('starts every send in order before it waits for any, so the queue holds them in that order', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const send = (id: string) => {
      started.push(id);
      return new Promise<void>((resolve) =>
        setTimeout(
          () => {
            finished.push(id);
            resolve();
          },
          id === 'i1' ? 20 : 1,
        ),
      );
    };

    await applyBulk(ids(3), { priority: 2 }, send);

    expect(started).toEqual(['i1', 'i2', 'i3']);
    expect(finished).toEqual(['i2', 'i3', 'i1']);
  });

  it('partial refusal reports N of M, with the code of each refusal, in order', async () => {
    const send = async (id: string) => {
      if (id === 'i2') throw new ApiError(403, 'forbidden', 'No');
      if (id === 'i4') throw new ApiError(404, 'not_found', 'Gone');
    };

    const result = await applyBulk(ids(5), { priority: 3 }, send);

    expect(result.ok).toBe(3);
    expect(result.failed).toEqual([
      { id: 'i2', code: 'forbidden' },
      { id: 'i4', code: 'not_found' },
    ]);
  });

  it('a failure that is not an answer of the server is reported as an error', async () => {
    const send = async () => {
      throw new Error('boom');
    };

    const result = await applyBulk(['i1'], { priority: 1 }, send);

    expect(result).toEqual({ ok: 0, failed: [{ id: 'i1', code: 'error' }] });
  });

  it('a send that throws at once does not stop the others', async () => {
    const send = (id: string): Promise<void> => {
      if (id === 'i1') throw new Error('sync failure');
      return Promise.resolve();
    };

    const result = await applyBulk(ids(3), { priority: 1 }, send);

    expect(result.ok).toBe(2);
    expect(result.failed).toEqual([{ id: 'i1', code: 'error' }]);
  });

  it('over 200 is refused with a message, and nothing is sent', async () => {
    const send = vi.fn(async () => {});

    await expect(applyBulk(ids(MAX_BULK + 1), { priority: 1 }, send)).rejects.toMatchObject({
      status: 400,
      code: 'too_many',
    });
    expect(send).not.toHaveBeenCalled();
    expect(MAX_BULK).toBe(200);
  });

  it('exactly 200 is allowed; no issue is a no-op', async () => {
    const send = vi.fn(async () => {});

    expect((await applyBulk(ids(200), { priority: 1 }, send)).ok).toBe(200);
    expect(await applyBulk([], { priority: 1 }, send)).toEqual({ ok: 0, failed: [] });
  });
});
