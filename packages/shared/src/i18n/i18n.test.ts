import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectLocale,
  missingKeys,
  placeholderMismatches,
  placeholdersOf,
  t,
  tn,
} from './index.ts';
import italian from './it.json' with { type: 'json' };

afterEach(() => vi.restoreAllMocks());

describe('t', () => {
  it('fills the brand placeholder in English', () => {
    expect(t('en', 'app.welcome', { brand: 'Acme' })).toBe('Welcome to Acme');
  });

  it('fills the brand placeholder in Italian', () => {
    expect(t('it', 'app.welcome', { brand: 'Acme' })).toBe('Benvenuto in Acme');
  });

  it('returns the key for an unknown key and logs it once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(t('en', 'does.not.exist')).toBe('does.not.exist');
    expect(t('en', 'does.not.exist')).toBe('does.not.exist');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('does.not.exist');
  });

  it('treats an inherited object property name as an unknown key', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(t('en', 'constructor')).toBe('constructor');
    expect(t('en', 'toString')).toBe('toString');
  });

  it('leaves a placeholder without a value visible instead of printing "undefined"', () => {
    expect(t('en', 'app.welcome')).toBe('Welcome to {brand}');
  });

  it('does not read placeholder values from the prototype', () => {
    expect(t('en', 'app.welcome', {})).toBe('Welcome to {brand}');
  });
});

describe('missingKeys', () => {
  it('is empty for the shipped catalogs', () => {
    expect(missingKeys()).toEqual([]);
  });

  it('lists a key present in en and absent in it', () => {
    const gap = missingKeys({ en: { a: 'A', b: 'B' }, it: { a: 'A' } });

    expect(gap).toEqual([{ locale: 'it', key: 'b' }]);
  });

  it('counts an empty translation as missing', () => {
    const gap = missingKeys({ en: { a: 'A' }, it: { a: '  ' } });

    expect(gap).toEqual([{ locale: 'it', key: 'a' }]);
  });
});

describe('detectLocale', () => {
  it.each([
    ['it', 'it'],
    ['it-IT', 'it'],
    ['it-CH', 'it'],
    ['en-US', 'en'],
    ['fr-FR', 'en'],
    ['', 'en'],
    [undefined, 'en'],
  ])('maps %s to %s', (language, expected) => {
    expect(detectLocale(language)).toBe(expected);
  });
});

describe('placeholdersOf', () => {
  it('lists the names between braces, each once, in order of first use', () => {
    expect(placeholdersOf('Welcome to {brand}')).toEqual(['brand']);
    expect(placeholdersOf('{count} issues in {team}, {count} open')).toEqual(['count', 'team']);
  });

  it('is empty for a text with none', () => {
    expect(placeholdersOf('Nothing here')).toEqual([]);
    expect(placeholdersOf('')).toEqual([]);
  });

  it('ignores braces that are not a name', () => {
    expect(placeholdersOf('{} { spaced } {a-b}')).toEqual([]);
  });
});

describe('placeholderMismatches', () => {
  it('is empty for the shipped catalogs', () => {
    expect(placeholderMismatches()).toEqual([]);
  });

  it('names a key whose placeholders differ between the languages', () => {
    const found = placeholderMismatches({
      en: { a: 'Hi {name}', b: '{x} of {y}', c: 'Plain' },
      it: { a: 'Ciao', b: '{y} su {x}', c: 'Semplice {oops}' },
    });

    expect(found).toEqual([
      { key: 'a', en: ['name'], it: [] },
      { key: 'c', en: [], it: ['oops'] },
    ]);
  });

  it('leaves a key that only one language has to the missing-key check', () => {
    expect(placeholderMismatches({ en: { a: '{x}' }, it: {} })).toEqual([]);
  });
});

describe('tn', () => {
  it('picks the singular for one and the plural for every other count, in English and Italian', () => {
    expect(tn('en', 'settings.teams.directory.count', 1)).toBe('1 member');
    expect(tn('en', 'settings.teams.directory.count', 0)).toBe('0 members');
    expect(tn('en', 'settings.teams.directory.count', 5)).toBe('5 members');
    expect(tn('it', 'settings.teams.directory.count', 1)).toBe('1 membro');
    expect(tn('it', 'settings.teams.directory.count', 2)).toBe('2 membri');
    expect(tn('it', 'settings.teams.directory.count', 1_000_000)).toBe('1000000 membri');
  });

  it('fills the other placeholders too, and the count is the number given', () => {
    expect(tn('en', 'bulk.selected', 3)).toBe('3 selected');
    expect(tn('it', 'bulk.selected', 1)).toBe('1 selezionata');
    expect(tn('it', 'bulk.selected', 3)).toBe('3 selezionate');
  });

  it('has both forms in both languages for every key it is used with', () => {
    for (const key of [
      'settings.teams.directory.count',
      'documents.state.offline',
      'workspace.signOut.confirmBody',
      'bulk.selected',
    ]) {
      for (const locale of ['en', 'it'] as const) {
        for (const form of ['one', 'other']) {
          expect(t(locale, `${key}.${form}`), `${locale} ${key}.${form}`).not.toBe(
            `${key}.${form}`,
          );
        }
      }
    }
  });
});

describe('the two roles in Italian', () => {
  // The two roles are "owner" and "admin" in both languages. "Proprietario" stays only where it says who a thing belongs to.
  const BELONGING = new Set(['import.teams.notListed']);

  it('never calls them proprietario or amministratore', () => {
    const offenders = Object.entries(italian as Record<string, string>).filter(
      ([key, text]) => /amministrator|propriet(ario|ari)\b/i.test(text) && !BELONGING.has(key),
    );

    expect(offenders.map(([key]) => key)).toEqual([]);
  });

  it('keeps the capital where a role stands alone as a label', () => {
    expect(t('it', 'role.owner')).toBe('Owner');
    expect(t('it', 'role.admin')).toBe('Admin');
    expect(t('it', 'connectApp.scope.name.admin')).toBe('Admin');
  });
});
