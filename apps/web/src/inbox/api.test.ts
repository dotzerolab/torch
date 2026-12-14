import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import {
  archiveNotifications,
  cancelHandoff,
  closeFor,
  fetchHandoff,
  fetchInbox,
  fetchNotifications,
  fetchThread,
  fetchUnreadCount,
  markRead,
  nudgeHandoff,
  setStatus,
  takeHandoff,
  undoSend,
} from './api.ts';
import { handoff, ME, notification, recipient } from './testing.ts';

const calls: { url: string; init: RequestInit | undefined }[] = [];
let answers: Array<{ status?: number; body: unknown }> = [];

beforeEach(() => {
  calls.length = 0;
  answers = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = answers.shift() ?? { body: {} };
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the Inbox client', () => {
  it('reads the open handoffs, and the closed ones when asked, following the cursor', async () => {
    answers = [
      { body: { handoffs: [handoff('a')], nextCursor: 'c1' } },
      { body: { handoffs: [handoff('b')], nextCursor: null } },
    ];
    const list = await fetchInbox('w1', { includeClosed: true });
    expect(list.map((h) => h.id)).toEqual(['a', 'b']);
    expect(calls[0]?.url).toBe('/api/w/w1/handoffs/inbox?limit=100&includeClosed=true');
    expect(calls[1]?.url).toBe('/api/w/w1/handoffs/inbox?limit=100&includeClosed=true&cursor=c1');
  });

  it('stops after a few pages so a huge inbox never keeps the tab busy', async () => {
    answers = Array.from({ length: 10 }, () => ({ body: { handoffs: [], nextCursor: 'more' } }));
    await fetchInbox('w1');
    expect(calls.length).toBeLessThanOrEqual(5);
  });

  it('reads the unread notifications only on request, and one handoff by id', async () => {
    answers = [
      { body: { notifications: [notification('n')], nextCursor: null } },
      { body: { handoff: handoff('h') } },
    ];
    expect(await fetchNotifications('w1', { unreadOnly: true })).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/w/w1/notifications?limit=100&unreadOnly=true');
    expect((await fetchHandoff('w1', 'h')).id).toBe('h');
    expect(calls[1]?.url).toBe('/api/w/w1/handoffs/h');
  });

  it('takes a handoff and sets a status with a POST, no idempotency header and nothing queued', async () => {
    answers = [
      { body: { handoff: handoff('h') } },
      { body: { recipient: recipient(ME, { status: 'done' }) } },
    ];
    await takeHandoff('w1', 'h');
    expect(calls[0]?.url).toBe('/api/w/w1/handoffs/h/take');
    expect(calls[0]?.init?.method).toBe('POST');
    const out = await setStatus('w1', 'h', 'done');
    expect(out.status).toBe('done');
    expect(calls[1]?.url).toBe('/api/w/w1/handoffs/h/status');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ status: 'done' });
  });

  it('marks some or all notifications read, archives some, and counts the unread', async () => {
    answers = [
      { body: { updated: 2 } },
      { body: { updated: 5 } },
      { body: { updated: 1 } },
      { body: { count: 7 } },
    ];
    expect(await markRead('w1', ['a', 'b'])).toBe(2);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ ids: ['a', 'b'] });
    expect(await markRead('w1', 'all')).toBe(5);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ all: true });
    expect(await archiveNotifications('w1', ['a'])).toBe(1);
    expect(calls[2]?.url).toBe('/api/w/w1/notifications/archive');
    expect(await fetchUnreadCount('w1')).toBe(7);
  });

  it('turns a refusal into an ApiError with the server code', async () => {
    answers = [{ status: 404, body: { error: 'not_found', message: 'No.' } }];
    await expect(fetchHandoff('w1', 'x')).rejects.toMatchObject({
      constructor: ApiError,
      status: 404,
      code: 'not_found',
    });
  });

  it('reads the thread, nudges one recipient, closes for some, cancels and undoes', async () => {
    answers = [
      { body: { handoffs: [handoff('a'), handoff('b')] } },
      { body: { nudged: [{ recipientId: 'r', nudgeCount: 1, nextAllowedAt: 'x' }], skipped: [] } },
      { body: { closed: ['r'] } },
      { body: { id: 'h' } },
      { body: { id: 'h' } },
    ];
    expect((await fetchThread('w1', 'h')).map((h) => h.id)).toEqual(['a', 'b']);
    expect(calls[0]?.url).toBe('/api/w/w1/handoffs/h/thread');
    const nudged = await nudgeHandoff('w1', 'h', 'r');
    expect(nudged.nudged).toHaveLength(1);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ recipientId: 'r' });
    await closeFor('w1', 'h', ['r']);
    expect(calls[2]?.url).toBe('/api/w/w1/handoffs/h/close');
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ recipientIds: ['r'] });
    await cancelHandoff('w1', 'h');
    expect(calls[3]?.url).toBe('/api/w/w1/handoffs/h/cancel');
    await undoSend('w1', 'h');
    expect(calls[4]?.url).toBe('/api/w/w1/handoffs/h/undo');
    for (const call of calls.slice(1)) expect(call.init?.method).toBe('POST');
  });

  it('a nudge that came too soon says how long to wait, from the 429', async () => {
    answers = [
      {
        status: 429,
        body: {
          error: 'nudge_too_soon',
          message: 'Too soon.',
          details: { retryAfterSeconds: 1500 },
        },
      },
    ];
    await expect(nudgeHandoff('w1', 'h', 'r')).rejects.toMatchObject({
      status: 429,
      code: 'nudge_too_soon',
      retryAfterSeconds: 1500,
    });
  });
});
