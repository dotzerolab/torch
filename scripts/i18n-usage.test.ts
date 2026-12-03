import { describe, expect, it } from 'vitest';
import { scanKeyUsage, untranslatedKeys, usageProblems } from './i18n-usage.ts';

const file = (content: string, path = 'app.tsx') => ({ path, content });

describe('scanKeyUsage', () => {
  it('finds the key of t(key) and of t(locale, key)', () => {
    const usage = scanKeyUsage([
      file(`const a = t('shell.settings');\nconst b = t(locale, 'common.close', { x: 1 });`),
    ]);

    expect(usage.literals.map((use) => use.key)).toEqual(['shell.settings', 'common.close']);
    expect(usage.literals[1]).toMatchObject({ path: 'app.tsx', line: 2 });
  });

  it('finds a labelKey property, and calls of t on an object', () => {
    const usage = scanKeyUsage([
      file(`const c = { id: 'x', labelKey: 'palette.cmd.help' };\nlocale.t('a.b');`),
    ]);

    expect(usage.literals.map((use) => use.key)).toEqual(['palette.cmd.help']);
  });

  it('finds the fixed head of a key built from a template', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of a source file that holds a template
    const usage = scanKeyUsage([file('t(`issue.priority.${n}`); t(`settings.nav.${id}.title`);')]);

    expect(usage.prefixes.map((use) => use.prefix)).toEqual(['issue.priority.', 'settings.nav.']);
  });

  it('leaves out a text that is not shaped like a key, and a call of something else', () => {
    const usage = scanKeyUsage([
      file(`t('Hello there'); t('plain'); format('shell.settings'); t(variable); other.t(1);`),
    ]);

    expect(usage.literals).toEqual([]);
    expect(usage.prefixes).toEqual([]);
  });

  it('notes every string that looks like a key, wherever it stands, as mentioned', () => {
    const usage = scanKeyUsage([
      file(`const rows = [{ label: 'picker.state' }, 'picker.priority'];`),
    ]);

    expect([...usage.mentioned].sort()).toEqual(['picker.priority', 'picker.state']);
  });
});

describe('scanKeyUsage: counts', () => {
  it('reads the base key of tn(locale, key, count) as its two forms', () => {
    const usage = scanKeyUsage([file("tn(locale, 'bulk.selected', 3); tn('a.b', 1);")]);

    expect(usage.literals.map((use) => use.key)).toEqual([
      'bulk.selected.one',
      'bulk.selected.other',
      'a.b.one',
      'a.b.other',
    ]);
    // The two forms count as mentioned, so a catalog's `.one` and `.other` are never reported as unused.
    expect([...usage.mentioned]).toEqual(
      expect.arrayContaining(['a.b.one', 'a.b.other', 'bulk.selected.one', 'bulk.selected.other']),
    );
  });
});

describe('usageProblems', () => {
  const english = {
    'shell.settings': 'Settings',
    'issue.priority.0': 'None',
    'issue.priority.1': 'Urgent',
  };

  it('is empty when every key used is in the catalog', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of a source file that holds a template
    const usage = scanKeyUsage([file("t('shell.settings'); t(`issue.priority.${n}`);")]);

    expect(usageProblems(usage, english)).toEqual({ unknown: [], emptyPrefixes: [] });
  });

  it('names a key the catalog lacks, where it is used', () => {
    const usage = scanKeyUsage([file("t('shell.settings');\nt('shell.setings');", 'a/b.tsx')]);

    expect(usageProblems(usage, english).unknown).toEqual([
      { key: 'shell.setings', path: 'a/b.tsx', line: 2 },
    ]);
  });

  it('names a dynamic prefix with no key under it', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of a source file that holds a template
    const usage = scanKeyUsage([file('t(`issue.severity.${n}`);')]);

    expect(usageProblems(usage, english).emptyPrefixes).toEqual([
      { prefix: 'issue.severity.', path: 'app.tsx', line: 1 },
    ]);
  });
});

describe('unusedKeys', () => {
  it('lists the keys nothing mentions, and counts a dynamic prefix as using what is under it', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of a source file that holds a template
    const usage = scanKeyUsage([file("t('a.used'); t(`group.${n}`); const k = 'list.mentioned';")]);

    expect(
      usage.unused({ 'a.used': 1, 'a.unused': 1, 'group.one': 1, 'list.mentioned': 1 }),
    ).toEqual(['a.unused']);
  });
});

describe('untranslatedKeys', () => {
  const catalogs = {
    en: { a: 'Team', b: 'Same words', c: 'Settings', d: 'Backlog {x}' },
    it: { a: 'Team', b: 'Same words', c: 'Impostazioni', d: 'Backlog {x}' },
  };

  it('lists the keys whose Italian is the English, but not the words that are the same in both', () => {
    expect(untranslatedKeys(catalogs, new Set(['Team', 'Backlog {x}']))).toEqual(['b']);
  });

  it('lists none when the Italian differs', () => {
    expect(untranslatedKeys({ en: { a: 'Hello' }, it: { a: 'Ciao' } }, new Set())).toEqual([]);
  });
});
