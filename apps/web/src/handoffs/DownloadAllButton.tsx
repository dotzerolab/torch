// "Download all as a zip": reads the manifest of the handoff (which also marks it opened for a recipient), then builds the
// zip in the browser (`downloadAll.ts`). Where the browser has the File System Access API the person picks the file first
// (that dialog needs the click, so it comes before any request) and the zip streams into it; elsewhere it is a normal
// download, and a set over 500 MB is offered as links one by one. The signed links live only in this component's memory.
import { useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { useLocale, useT } from '../design/locale.tsx';
import { handoffErrorMessage } from '../inbox/errors.ts';
import { fetchManifest } from './api.ts';
import { type DownloadDeps, downloadAll, perFileLinks } from './downloadAll.ts';

type Status =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'done' }
  | { kind: 'partial'; failed: string[] }
  | { kind: 'large'; links: { path: string; url: string }[] }
  | { kind: 'error'; error: unknown };

type SavePicker = (
  options: object,
) => Promise<{ createWritable: () => Promise<WritableStream<Uint8Array>> }>;

/** Hands a Blob to the browser as an ordinary download. */
function saveBlob(name: string, blob: Blob) {
  const link = document.createElement('a');
  const target = URL.createObjectURL(blob);
  link.href = target;
  link.download = name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(target), 60_000);
}

/** The file the person picks, open for writing; null when the browser cannot; `'cancelled'` when they close the dialog. */
async function pickSink(name: string): Promise<WritableStream<Uint8Array> | null | 'cancelled'> {
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (typeof picker !== 'function') return null;
  try {
    const handle = await picker.call(window, {
      suggestedName: name,
      types: [{ description: 'Zip', accept: { 'application/zip': ['.zip'] } }],
    });
    return await handle.createWritable();
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') return 'cancelled';
    // A picker that fails for any other reason leaves the ordinary download.
    return null;
  }
}

export function DownloadAllButton({
  workspaceId,
  handoffId,
  number,
  disabled = false,
  onDownloaded,
}: {
  workspaceId: string;
  handoffId: string;
  /** The number of the handoff, for the name of the file. */
  number: number;
  disabled?: boolean;
  /** The manifest was read: the handoff is opened, so the screen reads it again. */
  onDownloaded: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const name = `handoff-${number}.zip`;

  const run = async () => {
    setStatus({ kind: 'busy' });
    const sink = await pickSink(name);
    if (sink === 'cancelled') {
      setStatus({ kind: 'idle' });
      return;
    }
    let manifest: Awaited<ReturnType<typeof fetchManifest>>;
    try {
      manifest = await fetchManifest(workspaceId, handoffId);
    } catch (error) {
      setStatus({ kind: 'error', error });
      return;
    }
    const files = manifest.files.map(({ path, size, url }) => ({ path, size, url }));
    const deps: DownloadDeps = {
      fetch: (url) => fetch(url, { credentials: 'omit' }),
      sink,
      saveBlob,
      name,
    };
    const result = await downloadAll({ files }, deps);
    onDownloaded();
    if (result.ok) setStatus({ kind: 'done' });
    else if (result.tooLarge) setStatus({ kind: 'large', links: perFileLinks({ files }) });
    else setStatus({ kind: 'partial', failed: result.failed });
  };

  return (
    <div className="handoff-download">
      <Button
        size="sm"
        disabled={disabled}
        loading={status.kind === 'busy'}
        onClick={() => void run()}
      >
        {status.kind === 'busy' ? t('handoff.download.busy') : t('handoff.download.all')}
      </Button>
      {status.kind === 'done' ? (
        <p className="handoff-download__note" role="status">
          {t('handoff.download.done')}
        </p>
      ) : null}
      {status.kind === 'error' ? (
        <p className="handoff-download__note handoff-download__note--error" role="alert">
          {handoffErrorMessage(locale, status.error)}
        </p>
      ) : null}
      {status.kind === 'partial' ? (
        <div className="handoff-download__note handoff-download__note--error" role="alert">
          <p>{t('handoff.download.partial')}</p>
          <ul>
            {status.failed.map((path) => (
              <li key={path}>
                <span className="handoff-files__path">{path}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {status.kind === 'large' ? (
        <div className="handoff-download__note">
          <p>{t('handoff.download.tooLarge')}</p>
          <ul>
            {status.links.map((link) => (
              <li key={link.path}>
                <a href={link.url} rel="noopener noreferrer" target="_blank">
                  {link.path}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
