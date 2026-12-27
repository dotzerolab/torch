import { t } from '@torch/shared/i18n';
import { IMPORT_NOTE_CODES, IMPORT_RUN_ERROR_CODES } from '@torch/shared/import-access';
import { describe, expect, it } from 'vitest';
import { BLOCKER_CODES, UNPLACED_CODES } from './note-codes.ts';

// Every code the server can answer with has words, in both languages: a code with none would show a key.
const has = (key: string) => {
  for (const locale of ['en', 'it'] as const) {
    expect(t(locale, key), `${locale} ${key}`).not.toBe(key);
  }
};

describe('the sentences of the import screen', () => {
  it.each(IMPORT_RUN_ERROR_CODES)('a run that ended with %s has a sentence', (code) => {
    has(`import.ended.${code}`);
  });

  it.each(IMPORT_NOTE_CODES.filter((code) => code !== 'exposure'))(
    'a line of a report with code %s has a title and a sentence',
    (code) => {
      has(`import.note.${code}`);
      has(`import.note.${code}.title`);
    },
  );

  it('places every code of a line in a section, none is left unplaced', () => {
    expect(UNPLACED_CODES).toEqual([]);
    expect(BLOCKER_CODES).toContain('team_changed');
  });
});
