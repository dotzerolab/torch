import { t } from '@torch/shared/i18n';
import { IMPORT_ERROR_CODES } from '@torch/shared/import-access';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api.ts';
import { importErrorMessage } from './messages.ts';

describe('importErrorMessage', () => {
  it.each(IMPORT_ERROR_CODES)(
    '%s has a sentence in English and in Italian, and never shows the server text',
    (code) => {
      for (const locale of ['en', 'it'] as const) {
        const text = importErrorMessage(locale, new ApiError(409, code, 'developer text'));
        expect(text).not.toBe(`import.error.${code}`);
        expect(text).not.toContain('developer text');
        expect(text.length).toBeGreaterThan(10);
      }
    },
  );

  it('says how long to wait when the server says so, in whole minutes, at least one', () => {
    expect(importErrorMessage('en', new ApiError(429, 'rate_limited', 'x', 125))).toContain(
      '3 min',
    );
    expect(importErrorMessage('en', new ApiError(429, 'rate_limited', 'x', 5))).toContain('1 min');
  });

  it('a code of another screen goes to the shared words, not to this one', () => {
    expect(importErrorMessage('en', new ApiError(500, 'network', 'x'))).toBe(
      t('en', 'admin.error.network'),
    );
  });
});
