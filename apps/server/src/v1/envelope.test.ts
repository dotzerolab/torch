import { afterEach, describe, expect, it, vi } from 'vitest';
import { v1Error, v1InvalidJson, v1NotFound, v1OnError, v1TooLarge } from './envelope.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the /api/v1 error envelope', () => {
  it('is the flat { error, message } body with no-store, and details when given', async () => {
    const res = v1Error('invalid_input', 422, {
      message: 'title is required',
      details: { field: 'title' },
    });

    expect(res.status).toBe(422);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect(await res.json()).toEqual({
      error: 'invalid_input',
      message: 'title is required',
      details: { field: 'title' },
    });
  });

  it('uses the stock message of the code when none is given', async () => {
    const res = v1Error('forbidden', 403);

    expect(await res.json()).toEqual({
      error: 'forbidden',
      message: 'You cannot do this in this team.',
    });
  });

  it('a 401 says how to authenticate', async () => {
    const res = v1Error('unauthenticated', 401);

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys((await res.json()) as object).sort()).toEqual(['error', 'message']);
  });

  it('answers not found, invalid JSON and a body that is too large in the same shape', async () => {
    const notFound = v1NotFound();
    const invalidJson = v1InvalidJson();
    const tooLarge = v1TooLarge();

    expect([notFound.status, invalidJson.status, tooLarge.status]).toEqual([404, 400, 413]);
    for (const res of [notFound, invalidJson, tooLarge]) {
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as { error: string; message: string };
      expect(Object.keys(body).sort()).toEqual(['error', 'message']);
    }
    expect(((await v1NotFound().json()) as { error: string }).error).toBe('not_found');
    expect(((await v1InvalidJson().json()) as { error: string }).error).toBe('invalid_input');
    expect(((await v1TooLarge().json()) as { error: string }).error).toBe('invalid_input');
  });

  it('a thrown error answers 500 { error: internal } and logs its name and code, never a secret', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Built at run time: a literal of this shape in the source would be (rightly) flagged by the secret scanner.
    const secret = `trch_${'Q'.repeat(43)}`;
    const failure = Object.assign(new Error(`insert failed for ${secret}`), { code: '23505' });

    const res = v1OnError(failure);

    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('internal');
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(log).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('Error');
    expect(logged).toContain('23505');
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('insert failed');
  });
});
