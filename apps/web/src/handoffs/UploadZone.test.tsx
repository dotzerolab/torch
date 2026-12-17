// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';

const api = vi.hoisted(() => ({ deleteStagedFile: vi.fn() }));
vi.mock('./api.ts', () => api);

const net = vi.hoisted(() => ({ uploadHandoffFile: vi.fn() }));
vi.mock('./uploads.ts', async (original) => ({
  ...(await original<typeof import('./uploads.ts')>()),
  uploadHandoffFile: net.uploadHandoffFile,
}));

const { UploadZone } = await import('./UploadZone.tsx');
const { useHandoffUploads } = await import('./useHandoffUploads.ts');

function Harness() {
  const uploads = useHandoffUploads('w');
  return (
    <>
      <UploadZone uploads={uploads} />
      <output data-testid="state">
        {uploads.busy ? 'busy' : 'idle'}|{uploads.readyIds.join(',')}|{uploads.failedCount}
      </output>
    </>
  );
}

const state = () => screen.getByTestId('state').textContent;

function fileOf(path: string, size = 3): File {
  const file = new File(['x'.repeat(size)], path.split('/').at(-1) ?? path);
  Object.defineProperty(file, 'webkitRelativePath', { value: path.includes('/') ? path : '' });
  return file;
}

function show() {
  return render(
    <LocaleProvider locale="en">
      <Harness />
    </LocaleProvider>,
  );
}

/** An upload that finishes when the test says so. */
function held() {
  const open: { path: string; ok: () => void; fail: (error: unknown) => void }[] = [];
  net.uploadHandoffFile.mockImplementation(
    (_ws: string, candidate: { path: string }, onProgress: (f: number) => void) =>
      new Promise((resolve, reject) => {
        onProgress(0.5);
        open.push({
          path: candidate.path,
          ok: () => resolve({ id: `s-${candidate.path}` }),
          fail: reject,
        });
      }),
  );
  return open;
}

beforeEach(() => {
  api.deleteStagedFile.mockReset().mockResolvedValue(undefined);
  net.uploadHandoffFile.mockReset().mockImplementation(async (_w: string, c: { path: string }) => ({
    id: `s-${c.path}`,
  }));
});
afterEach(() => cleanup());

describe('the upload zone', () => {
  it('adds files with the button and lists each with its size', async () => {
    const user = userEvent.setup();
    show();
    await user.upload(screen.getByTestId('upload-files'), [fileOf('a.txt', 1500), fileOf('b.txt')]);
    await waitFor(() => expect(state()).toBe('idle|s-a.txt,s-b.txt|0'));
    const list = screen.getByRole('list', { name: 'Files to send' });
    expect(within(list).getByText('a.txt')).toBeTruthy();
    expect(within(list).getByText(/^1\.5\s?kB$/)).toBeTruthy();
  });

  it('a folder keeps its tree: the paths are the relative ones', async () => {
    const user = userEvent.setup();
    show();
    await user.upload(screen.getByTestId('upload-folder'), [
      fileOf('docs/a.md'),
      fileOf('docs/img/b.png'),
      fileOf('docs/img/c.png'),
    ]);
    await waitFor(() => expect(net.uploadHandoffFile).toHaveBeenCalledTimes(3));
    expect(net.uploadHandoffFile.mock.calls.map((call) => call[1].path).sort()).toEqual([
      'docs/a.md',
      'docs/img/b.png',
      'docs/img/c.png',
    ]);
  });

  it('uploads at most 4 at a time', async () => {
    const user = userEvent.setup();
    const open = held();
    show();
    await user.upload(
      screen.getByTestId('upload-files'),
      Array.from({ length: 6 }, (_, i) => fileOf(`f${i}.txt`)),
    );
    await waitFor(() => expect(open).toHaveLength(4));
    expect(state()).toMatch(/^busy/);
    await act(async () => open[0]?.ok());
    await waitFor(() => expect(open).toHaveLength(5));
    await act(async () => {
      for (const one of open.slice(1)) one.ok();
    });
    await waitFor(() => expect(open).toHaveLength(6));
    await act(async () => open[5]?.ok());
    await waitFor(() => expect(state()).toMatch(/^idle/));
  });

  it('a path with .. is refused before upload and listed', async () => {
    const user = userEvent.setup();
    show();
    await user.upload(screen.getByTestId('upload-folder'), [
      fileOf('ok/a.txt'),
      fileOf('ok/../../evil.txt'),
    ]);
    await waitFor(() => expect(net.uploadHandoffFile).toHaveBeenCalledTimes(1));
    const refused = await screen.findByRole('alert');
    expect(refused).toHaveTextContent('ok/../../evil.txt');
    expect(refused).toHaveTextContent(/not a valid path/i);
    expect(net.uploadHandoffFile.mock.calls[0]?.[1].path).toBe('ok/a.txt');
  });

  it('a duplicate folded path is refused', async () => {
    const user = userEvent.setup();
    show();
    await user.upload(screen.getByTestId('upload-files'), [fileOf('A.txt')]);
    await user.upload(screen.getByTestId('upload-files'), [fileOf('a.txt')]);
    const refused = await screen.findByRole('alert');
    expect(refused).toHaveTextContent('a.txt');
    expect(refused).toHaveTextContent(/already in the list/i);
    expect(net.uploadHandoffFile).toHaveBeenCalledTimes(1);
  });

  it('a file over the limit is refused with the number shown', async () => {
    const user = userEvent.setup();
    net.uploadHandoffFile.mockRejectedValue(
      new ApiError(413, 'file_too_large', 'too big', undefined, { maxBytes: 100_000_000 }),
    );
    show();
    await user.upload(screen.getByTestId('upload-files'), [fileOf('big.bin')]);
    const row = await screen.findByText(/larger than the limit of 100\s?MB/i);
    expect(row).toBeTruthy();
    // Trying again cannot help: no Retry, only Remove.
    expect(screen.queryByRole('button', { name: /Retry big\.bin/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove big.bin' })).toBeTruthy();
    // And the next file over what the server said is refused without a request.
    await user.upload(screen.getByTestId('upload-files'), [fileOf('huge.bin', 150_000_000)]);
    await waitFor(() => expect(screen.getAllByText(/100\s?MB/).length).toBeGreaterThan(1));
    expect(net.uploadHandoffFile).toHaveBeenCalledTimes(1);
  });

  it('a failed upload offers retry and does not block the others', async () => {
    const user = userEvent.setup();
    net.uploadHandoffFile.mockImplementation(async (_w: string, c: { path: string }) => {
      if (c.path === 'bad.txt' && net.uploadHandoffFile.mock.calls.length <= 3) {
        throw new ApiError(0, 'network', 'down');
      }
      return { id: `s-${c.path}` };
    });
    show();
    await user.upload(screen.getByTestId('upload-files'), [
      fileOf('a.txt'),
      fileOf('bad.txt'),
      fileOf('c.txt'),
    ]);
    await waitFor(() => expect(state()).toBe('idle|s-a.txt,s-c.txt|1'));
    await user.click(screen.getByRole('button', { name: 'Retry bad.txt' }));
    await waitFor(() => expect(state()).toBe('idle|s-a.txt,s-bad.txt,s-c.txt|0'));
  });

  it('removing a file deletes its staged row', async () => {
    const user = userEvent.setup();
    show();
    await user.upload(screen.getByTestId('upload-files'), [fileOf('a.txt'), fileOf('b.txt')]);
    await waitFor(() => expect(state()).toBe('idle|s-a.txt,s-b.txt|0'));
    await user.click(screen.getByRole('button', { name: 'Remove a.txt' }));
    expect(api.deleteStagedFile).toHaveBeenCalledWith('w', 's-a.txt');
    await waitFor(() => expect(state()).toBe('idle|s-b.txt|0'));
    expect(screen.queryByText('a.txt')).toBeNull();
  });

  it('removing a file that is still uploading stops it', async () => {
    const user = userEvent.setup();
    const signals: AbortSignal[] = [];
    net.uploadHandoffFile.mockImplementation(
      (_w: string, _c: unknown, _p: unknown, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    );
    show();
    await user.upload(screen.getByTestId('upload-files'), [fileOf('slow.bin')]);
    await waitFor(() => expect(signals).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Remove slow.bin' }));
    expect(signals[0]?.aborted).toBe(true);
    expect(state()).toBe('idle||0');
  });
});
