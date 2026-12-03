// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import type { TemplateDto } from '@torch/shared/templates';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';

const api = vi.hoisted(() => ({
  templates: vi.fn(),
  createTemplate: vi.fn(),
  updateTemplate: vi.fn(),
  deleteTemplate: vi.fn(),
}));
vi.mock('../settings/admin-api.ts', () => ({ adminApi: api }));

const { useTemplates, resetTemplates } = await import('./useTemplates.ts');

const template = (id: string, name: string, over: Partial<TemplateDto> = {}): TemplateDto => ({
  id,
  teamId: 't1',
  name,
  fields: {},
  createdAt: '2026-12-02T09:00:00Z',
  updatedAt: '2026-12-02T09:00:00Z',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  resetTemplates();
});

describe('useTemplates', () => {
  it('reads the templates of the team on mount and says when they are there', async () => {
    api.templates.mockResolvedValue({ templates: [template('a', 'Bug report')] });

    const { result } = renderHook(() => useTemplates('w1', 't1'));
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(api.templates).toHaveBeenCalledWith('w1', 't1');
    expect(result.current.templates.map((entry) => entry.name)).toEqual(['Bug report']);
    expect(result.current.failed).toBe(false);
  });

  it('keeps one list per team and one request for users that start together', async () => {
    api.templates.mockResolvedValue({ templates: [template('a', 'Bug report')] });

    const first = renderHook(() => useTemplates('w1', 't1'));
    const second = renderHook(() => useTemplates('w1', 't1'));
    await waitFor(() =>
      expect(first.result.current.ready && second.result.current.ready).toBe(true),
    );

    expect(api.templates).toHaveBeenCalledTimes(1);
  });

  it('reads again when the window gets focus and when the connection comes back', async () => {
    api.templates.mockResolvedValueOnce({ templates: [template('a', 'One')] });
    const { result } = renderHook(() => useTemplates('w1', 't1'));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));

    api.templates.mockResolvedValueOnce({ templates: [] });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(result.current.templates).toHaveLength(0));

    api.templates.mockResolvedValueOnce({ templates: [template('b', 'Two')] });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() =>
      expect(result.current.templates.map((entry) => entry.name)).toEqual(['Two']),
    );
  });

  it('keeps the last list of this visit when a read does not reach the server', async () => {
    api.templates.mockResolvedValueOnce({ templates: [template('a', 'One')] });
    const { result } = renderHook(() => useTemplates('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    api.templates.mockRejectedValueOnce(new ApiError(0, 'network', 'offline'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.templates.map((entry) => entry.name)).toEqual(['One']);
  });

  it('empties the list of a team the person cannot see (404)', async () => {
    api.templates.mockResolvedValueOnce({ templates: [template('a', 'One')] });
    const { result } = renderHook(() => useTemplates('w1', 't1'));
    await waitFor(() => expect(result.current.templates).toHaveLength(1));

    api.templates.mockRejectedValueOnce(new ApiError(404, 'not_found', 'Not found.'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(result.current.teamGone).toBe(true));
    expect(result.current.templates).toEqual([]);
  });

  it('reads the list again after a create, an update and a delete', async () => {
    api.templates.mockResolvedValueOnce({ templates: [] });
    const { result } = renderHook(() => useTemplates('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    api.createTemplate.mockResolvedValue({ template: template('a', 'Bug report') });
    api.templates.mockResolvedValueOnce({ templates: [template('a', 'Bug report')] });
    await act(async () => {
      await result.current.create({ name: 'Bug report', fields: { priority: 2 } });
    });
    expect(api.createTemplate).toHaveBeenCalledWith('w1', {
      name: 'Bug report',
      teamId: 't1',
      fields: { priority: 2 },
    });
    expect(result.current.templates).toHaveLength(1);

    api.updateTemplate.mockResolvedValue({ template: template('a', 'Renamed') });
    api.templates.mockResolvedValueOnce({ templates: [template('a', 'Renamed')] });
    await act(async () => {
      await result.current.update('a', { name: 'Renamed' });
    });
    expect(api.updateTemplate).toHaveBeenCalledWith('w1', 'a', { name: 'Renamed' });
    expect(result.current.templates[0]?.name).toBe('Renamed');

    api.deleteTemplate.mockResolvedValue({ id: 'a' });
    api.templates.mockResolvedValueOnce({ templates: [] });
    await act(async () => {
      await result.current.remove('a');
    });
    expect(api.deleteTemplate).toHaveBeenCalledWith('w1', 'a');
    expect(result.current.templates).toEqual([]);
  });

  it('lets a refused write through to the caller and keeps the list', async () => {
    api.templates.mockResolvedValue({ templates: [template('a', 'One')] });
    const { result } = renderHook(() => useTemplates('w1', 't1'));
    await waitFor(() => expect(result.current.ready).toBe(true));

    api.createTemplate.mockRejectedValue(new ApiError(409, 'template_limit', 'Too many.'));
    await expect(result.current.create({ name: 'X', fields: {} })).rejects.toMatchObject({
      code: 'template_limit',
    });

    expect(result.current.templates).toHaveLength(1);
  });

  it('reset empties what was read, for one team or for all, and drops an answer asked for before it', async () => {
    let answer: (value: { templates: TemplateDto[] }) => void = () => {};
    api.templates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { result } = renderHook(() => useTemplates('w1', 't1'));
    act(() => resetTemplates('w1', 't1'));

    await act(async () => answer({ templates: [template('a', 'Stale')] }));

    expect(result.current.templates).toEqual([]);
  });
});
