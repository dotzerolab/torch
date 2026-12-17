// The files of a handoff: drop files or a folder on the zone (the tree is kept), or use the two buttons. Each file shows
// its progress and can be retried (unless it is over the size limit, where trying again cannot help) or removed. A file
// that is not allowed is listed above, with the reason, and never leaves the browser.
import { HANDOFF_LIMITS } from '@torch/shared/handoff';
import { type DragEvent, useRef, useState } from 'react';
import { Button } from '../design/components/Button.tsx';
import { cx } from '../design/cx.ts';
import { useLocale, useT, useTn } from '../design/locale.tsx';
import { handoffErrorMessage } from '../inbox/errors.ts';
import { formatBytes } from '../inbox/format.ts';
import { candidatesFromDrop, candidatesFromFiles, type Refusal } from './uploads.ts';
import type { HandoffUploads, UploadItem } from './useHandoffUploads.ts';

export function UploadZone({
  uploads,
  disabled = false,
}: {
  uploads: HandoffUploads;
  disabled?: boolean;
}) {
  const t = useT();
  const tn = useTn();
  const locale = useLocale();
  const files = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    if (disabled) return;
    // The entries are taken inside the event (before any await) by `candidatesFromDrop`.
    void candidatesFromDrop(event.dataTransfer.items).then(uploads.add);
  };

  const refusalText = (refusal: Refusal) => {
    switch (refusal.reason) {
      case 'duplicate':
        return t('handoff.upload.refused.duplicate');
      case 'empty':
        return t('handoff.upload.refused.empty');
      case 'too_many':
        return t('handoff.upload.refused.too_many', { max: String(HANDOFF_LIMITS.attachments) });
      case 'too_large':
        return t('handoff.upload.error.too_large', {
          limit: formatBytes(locale, refusal.limit ?? 0),
        });
      default:
        return t('handoff.upload.refused.path');
    }
  };

  const errorText = (item: UploadItem) => {
    const error = item.error;
    if (!error) return '';
    if (error.code === 'file_too_large') {
      return error.limit === undefined
        ? t('handoff.upload.error.too_large_unknown')
        : t('handoff.upload.error.too_large', { limit: formatBytes(locale, error.limit) });
    }
    return handoffErrorMessage(locale, { code: error.code, message: error.message });
  };

  return (
    <section
      className={cx('upload-zone', over && 'upload-zone--over')}
      aria-label={t('handoff.upload.zone')}
      onDragOver={(event) => {
        if (disabled) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <p className="upload-zone__drop">{t('handoff.upload.drop')}</p>
      <div className="upload-zone__buttons">
        <Button size="sm" disabled={disabled} onClick={() => files.current?.click()}>
          {t('handoff.upload.addFiles')}
        </Button>
        <Button
          size="sm"
          disabled={disabled}
          onClick={() => document.getElementById('upload-folder-input')?.click()}
        >
          {t('handoff.upload.addFolder')}
        </Button>
      </div>
      <input
        ref={files}
        type="file"
        multiple
        hidden
        data-testid="upload-files"
        disabled={disabled}
        onChange={(event) => {
          uploads.add(candidatesFromFiles(event.target.files ?? []));
          event.target.value = '';
        }}
      />
      <input
        id="upload-folder-input"
        type="file"
        multiple
        hidden
        data-testid="upload-folder"
        disabled={disabled}
        ref={(element) => element?.setAttribute('webkitdirectory', '')}
        onChange={(event) => {
          uploads.add(candidatesFromFiles(event.target.files ?? []));
          event.target.value = '';
        }}
      />

      {uploads.refused.length > 0 ? (
        <div className="upload-zone__refused" role="alert">
          <p>{t('handoff.upload.refused.title')}</p>
          <ul>
            {uploads.refused.map((refusal) => (
              <li key={`${refusal.path}:${refusal.reason}`}>
                <span className="upload-zone__path">{refusal.path}</span>: {refusalText(refusal)}
              </li>
            ))}
          </ul>
          <Button size="sm" variant="ghost" onClick={uploads.dismissRefused}>
            {t('common.close')}
          </Button>
        </div>
      ) : null}

      {uploads.items.length > 0 ? (
        <>
          <ul className="upload-zone__list" aria-label={t('handoff.upload.list')}>
            {uploads.items.map((item) => (
              <li
                key={item.id}
                className={cx('upload-zone__row', `upload-zone__row--${item.status}`)}
              >
                <span className="upload-zone__path">{item.path}</span>
                <span className="upload-zone__size">{formatBytes(locale, item.size)}</span>
                {item.status === 'uploading' ? (
                  <progress
                    value={item.progress}
                    max={1}
                    aria-label={t('handoff.upload.progress', { path: item.path })}
                  />
                ) : item.status === 'done' ? (
                  <span className="upload-zone__state">{t('handoff.upload.done')}</span>
                ) : item.status === 'queued' ? (
                  <span className="upload-zone__state">{t('handoff.upload.queued')}</span>
                ) : (
                  <span className="upload-zone__state upload-zone__state--error">
                    {errorText(item)}
                  </span>
                )}
                {item.status === 'failed' && item.error?.code !== 'file_too_large' ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('handoff.upload.retry', { path: item.path })}
                    disabled={disabled}
                    onClick={() => uploads.retry(item.id)}
                  >
                    {t('inbox.retry')}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('handoff.upload.remove', { path: item.path })}
                  disabled={disabled}
                  onClick={() => uploads.remove(item.id)}
                >
                  {t('handoff.upload.removeShort')}
                </Button>
              </li>
            ))}
          </ul>
          <p className="upload-zone__summary">
            {tn('handoff.upload.summary', uploads.items.length, {
              size: formatBytes(locale, uploads.totalBytes),
            })}
          </p>
        </>
      ) : null}
    </section>
  );
}
