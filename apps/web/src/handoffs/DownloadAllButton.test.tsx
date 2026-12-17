// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api.ts';
import { LocaleProvider } from '../design/locale.tsx';

const api = vi.hoisted(() => ({ fetchManifest: vi.fn() }));
vi.mock('./api.ts', () => api);

const zip = vi.hoisted(() => ({ downloadAll: vi.fn(), perFileLinks: vi.fn() }));
vi.mock('./downloadAll.ts', async (original) => ({
  ...(await original<typeof import('./downloadAll.ts')>()),
  downloadAll: zip.downloadAll,
  perFileLinks: zip.perFileLinks,
}));

const { DownloadAllButton } = await import('./DownloadAllButton.tsx');

const MANIFEST = {
  files: [{ id: 'f1', path: 'a/b.txt', size: 3, url: 'https://storage.example/k?sig=1' }],
  totalBytes: 3,
};

function show(onDownloaded = vi.fn(), disabled = false) {
  render(
    <LocaleProvider locale="en">
      <DownloadAllButton
        workspaceId="w"
        handoffId="h1"
        number={7}
        disabled={disabled}
        onDownloaded={onDownloaded}
      />
    </LocaleProvider>,
  );
  return onDownloaded;
}

beforeEach(() => {
  api.fetchManifest.mockReset().mockResolvedValue(MANIFEST);
  zip.downloadAll.mockReset().mockResolvedValue({ ok: true });
  zip.perFileLinks.mockReset().mockReturnValue([]);
  Reflect.deleteProperty(window, 'showSaveFilePicker');
});
afterEach(() => cleanup());

describe('the download-all button', () => {
  it('reads the manifest, zips with the blob fallback, and tells the screen the handoff was downloaded', async () => {
    const user = userEvent.setup();
    const done = show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    await waitFor(() => expect(zip.downloadAll).toHaveBeenCalled());
    expect(api.fetchManifest).toHaveBeenCalledWith('w', 'h1');
    const [manifest, deps] = zip.downloadAll.mock.calls[0] ?? [];
    expect(manifest).toEqual({
      files: [{ path: 'a/b.txt', size: 3, url: 'https://storage.example/k?sig=1' }],
    });
    expect(deps.sink).toBeNull();
    expect(deps.name).toBe('handoff-7.zip');
    expect(await screen.findByText('Downloaded.')).toBeTruthy();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('with the File System Access API the zip streams into the file the person chose, picked first', async () => {
    const user = userEvent.setup();
    const writable = new WritableStream();
    const picker = vi.fn(async () => ({ createWritable: async () => writable }));
    Object.defineProperty(window, 'showSaveFilePicker', { value: picker, configurable: true });
    show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    await waitFor(() => expect(zip.downloadAll).toHaveBeenCalled());
    expect(picker).toHaveBeenCalledTimes(1);
    expect(picker.mock.invocationCallOrder[0]).toBeLessThan(
      api.fetchManifest.mock.invocationCallOrder[0] ?? 0,
    );
    expect(zip.downloadAll.mock.calls[0]?.[1].sink).toBe(writable);
  });

  it('a cancelled save dialog does nothing and asks nothing', async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, 'showSaveFilePicker', {
      value: vi.fn(async () => {
        throw new DOMException('cancelled', 'AbortError');
      }),
      configurable: true,
    });
    const done = show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Download all as a zip' })).toBeEnabled(),
    );
    expect(api.fetchManifest).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });

  it('lists the files that could not be added, by path', async () => {
    const user = userEvent.setup();
    zip.downloadAll.mockResolvedValue({ ok: false, failed: ['../x', 'gone.txt'] });
    const done = show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    const note = await screen.findByRole('alert');
    expect(note).toHaveTextContent('These files could not be added to the zip');
    expect(within(note).getByText('../x')).toBeTruthy();
    expect(within(note).getByText('gone.txt')).toBeTruthy();
    // The handoff was still opened by the manifest call: the screen reads it again.
    expect(done).toHaveBeenCalled();
  });

  it('too large for the browser: offers the files one by one', async () => {
    const user = userEvent.setup();
    zip.downloadAll.mockResolvedValue({ ok: false, failed: [], tooLarge: true });
    zip.perFileLinks.mockReturnValue([
      { path: 'big/one.bin', url: 'https://storage.example/one?sig=1' },
      { path: 'big/two.bin', url: 'https://storage.example/two?sig=2' },
    ]);
    show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    expect(await screen.findByText(/too large to zip in the browser/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'big/one.bin' });
    expect(link).toHaveAttribute('href', 'https://storage.example/one?sig=1');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(screen.getByRole('link', { name: 'big/two.bin' })).toBeTruthy();
  });

  it('a refused manifest says so and can be tried again', async () => {
    const user = userEvent.setup();
    api.fetchManifest.mockRejectedValueOnce(new ApiError(404, 'not_found', 'gone'));
    show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer exists/);
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    await waitFor(() => expect(zip.downloadAll).toHaveBeenCalled());
  });

  it('is off when the handoff cannot be reached', () => {
    show(vi.fn(), true);
    expect(screen.getByRole('button', { name: 'Download all as a zip' })).toBeDisabled();
  });

  it('the links appear nowhere but in the list: not in the page text, not in storage', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Download all as a zip' }));
    await screen.findByText('Downloaded.');
    expect(document.body.textContent).not.toContain('storage.example');
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });
});
