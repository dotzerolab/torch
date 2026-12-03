// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import type { MentionCandidateDto } from '@torch/shared/mentions';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';

const api = vi.hoisted(() => ({ mentionCandidates: vi.fn() }));
vi.mock('../settings/admin-api.ts', () => ({ adminApi: api }));

const { useMentionCandidates, resetMentionCandidates } = await import('./useMentionCandidates.ts');

const person = (handle: string, name = handle.toUpperCase()): MentionCandidateDto => ({
  id: `id-${handle}`,
  name,
  handle,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetMentionCandidates();
});

describe('useMentionCandidates', () => {
  it('reads the people of the team on first use and says when they are there', async () => {
    api.mentionCandidates.mockResolvedValue({ members: [person('ada'), person('Bo')] });

    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(api.mentionCandidates).toHaveBeenCalledWith('w1', 't1');
    expect(result.current.members.map((member) => member.handle)).toEqual(['ada', 'Bo']);
    expect(result.current.handles).toEqual(new Set(['ada', 'bo']));
    expect(result.current.failed).toBe(false);
  });

  it('caches per team: a second user of the same team asks nothing, another team asks once', async () => {
    api.mentionCandidates.mockImplementation(async (_ws: string, team: string) => ({
      members: [person(team === 't1' ? 'one' : 'two')],
    }));

    const first = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(first.result.current.ready).toBe(true));
    const second = renderHook(() => useMentionCandidates('w1', 't1'));
    const other = renderHook(() => useMentionCandidates('w1', 't2'));
    await waitFor(() => expect(other.result.current.ready).toBe(true));

    expect(second.result.current.members.map((member) => member.handle)).toEqual(['one']);
    expect(other.result.current.members.map((member) => member.handle)).toEqual(['two']);
    expect(api.mentionCandidates).toHaveBeenCalledTimes(2);
  });

  it('shares one request between users that start together', async () => {
    api.mentionCandidates.mockResolvedValue({ members: [person('ada')] });

    const a = renderHook(() => useMentionCandidates('w1', 't1'));
    const b = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(a.result.current.ready && b.result.current.ready).toBe(true));

    expect(api.mentionCandidates).toHaveBeenCalledTimes(1);
  });

  it('reads again when the window gets focus and when the connection comes back', async () => {
    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada'), person('bo')] });
    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(result.current.members).toHaveLength(2));

    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada')] });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(result.current.members).toHaveLength(1));

    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada'), person('cy')] });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() =>
      expect(result.current.members.map((member) => member.handle)).toEqual(['ada', 'cy']),
    );
    expect(api.mentionCandidates).toHaveBeenCalledTimes(3);
  });

  it('reads again on demand, for the field that got the focus', async () => {
    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada'), person('bo')] });
    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada')] });
    await act(async () => result.current.refresh());

    expect(result.current.members.map((member) => member.handle)).toEqual(['ada']);
  });

  it('keeps the last list of this visit offline, and says the read failed', async () => {
    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada')] });
    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    api.mentionCandidates.mockRejectedValueOnce(new ApiError(0, 'network', 'offline'));
    await act(async () => result.current.refresh());

    expect(result.current.failed).toBe(true);
    expect(result.current.members.map((member) => member.handle)).toEqual(['ada']);
  });

  it('lists nobody when the very first read fails: it never falls back to another list', async () => {
    api.mentionCandidates.mockRejectedValue(new ApiError(0, 'network', 'offline'));

    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(result.current.failed).toBe(true);
    expect(result.current.members).toEqual([]);
    expect(result.current.handles.size).toBe(0);
  });

  it('empties the list of a team the person cannot see (404) without calling it a failure', async () => {
    api.mentionCandidates.mockResolvedValueOnce({ members: [person('ada')] });
    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    await waitFor(() => expect(result.current.members).toHaveLength(1));

    api.mentionCandidates.mockRejectedValueOnce(new ApiError(404, 'not_found', 'Not found.'));
    await act(async () => result.current.refresh());

    expect(result.current.members).toEqual([]);
    expect(result.current.failed).toBe(false);
  });

  it('asks nothing for no team', async () => {
    const { result } = renderHook(() => useMentionCandidates('w1', null));

    expect(result.current).toMatchObject({ members: [], ready: true, failed: false });
    expect(api.mentionCandidates).not.toHaveBeenCalled();
  });

  it('reset empties what was read, for one team or for all', async () => {
    api.mentionCandidates.mockResolvedValue({ members: [person('ada')] });
    const one = renderHook(() => useMentionCandidates('w1', 't1'));
    const two = renderHook(() => useMentionCandidates('w1', 't2'));
    await waitFor(() => expect(one.result.current.ready && two.result.current.ready).toBe(true));

    // A list that is read again after the reset starts from nothing.
    api.mentionCandidates.mockImplementation(() => new Promise(() => {}));
    act(() => resetMentionCandidates('w1', 't1'));
    expect(one.result.current).toMatchObject({ members: [], ready: false });
    expect(two.result.current.members).toHaveLength(1);
    act(() => resetMentionCandidates());
    expect(two.result.current).toMatchObject({ members: [], ready: false });
  });

  it('drops an answer that was asked for before a reset', async () => {
    let answer: (value: { members: MentionCandidateDto[] }) => void = () => {};
    api.mentionCandidates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { result } = renderHook(() => useMentionCandidates('w1', 't1'));
    act(() => resetMentionCandidates('w1', 't1'));

    await act(async () => answer({ members: [person('stale')] }));

    expect(result.current.members.map((member) => member.handle)).not.toContain('stale');
  });
});
