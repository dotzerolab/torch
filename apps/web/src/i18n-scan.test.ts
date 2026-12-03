import { describe, expect, it } from 'vitest';
import { findHardcodedText, findLocaleFreeFormatting } from './i18n-scan.ts';

const text = (source: string) =>
  findHardcodedText('app.tsx', source).map((f) => `${f.line}:${f.found}`);
const formats = (source: string) =>
  findLocaleFreeFormatting('app.ts', source).map((f) => `${f.line}:${f.found}`);

describe('findHardcodedText: text in JSX', () => {
  it('flags words typed into the markup', () => {
    expect(text('const a = <p>Hello there</p>;')).toEqual(['1:Hello there']);
    expect(text('const a = (\n  <div>\n    <span>Cancel</span>\n  </div>\n);')).toEqual([
      '3:Cancel',
    ]);
  });

  it('leaves text that comes from the catalog, symbols, digits and spaces', () => {
    expect(text("const a = <p>{t('shell.title')}</p>;")).toEqual([]);
    expect(text('const a = <p> · </p>;')).toEqual([]);
    expect(text('const a = <p>12 / 40</p>;')).toEqual([]);
    expect(text('const a = <p>{name} — {count}</p>;')).toEqual([]);
  });

  it('leaves the names of keys', () => {
    expect(text('const a = <kbd>Esc</kbd>;')).toEqual([]);
    expect(text('const a = <Kbd>Ctrl</Kbd>;')).toEqual([]);
  });
});

describe('findHardcodedText: attributes', () => {
  it.each(['aria-label', 'placeholder', 'title', 'alt', 'label'])('flags a plain %s', (name) => {
    expect(text(`const a = <input ${name}="Search" />;`)).toEqual([`1:Search`]);
    expect(text(`const a = <input ${name}={'Search'} />;`)).toEqual([`1:Search`]);
  });

  it('flags a plain word beside a translated one, and the words of a template', () => {
    expect(text("const a = <i aria-label={ok ? 'Open' : t('a.b')} />;")).toEqual(['1:Open']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of a source file that holds a template
    expect(text('const a = <i title={`Item ${n}`} />;')).toEqual(['1:Item ']);
  });

  it('leaves text from the catalog, a name held in a variable and an attribute that is not read out', () => {
    expect(text("const a = <i aria-label={t('a.b')} />;")).toEqual([]);
    expect(text('const a = <i aria-label={label} placeholder={props.hint} />;')).toEqual([]);
    expect(text("const a = <i aria-label={t(locale, 'a.b', { x: 'plain words' })} />;")).toEqual(
      [],
    );
    expect(text('const a = <i className="plain words" data-testid="some id" />;')).toEqual([]);
    expect(text('const a = <i type="submit" role="dialog" />;')).toEqual([]);
  });
});

describe('findLocaleFreeFormatting', () => {
  it('flags a date or a number formatted in the language of the machine or of English only', () => {
    expect(formats('const a = d.toLocaleDateString();')).toEqual(['1:toLocaleDateString']);
    expect(formats("const a = d.toLocaleDateString('en-US');")).toEqual(['1:toLocaleDateString']);
    expect(formats('const a = d.toLocaleString(undefined, { hour: "2-digit" });')).toEqual([
      '1:toLocaleString',
    ]);
    expect(formats('const a = n.toLocaleTimeString();')).toEqual(['1:toLocaleTimeString']);
    expect(formats('const a = new Intl.DateTimeFormat();')).toEqual(['1:Intl.DateTimeFormat']);
    expect(formats("const a = new Intl.NumberFormat('en-US', { style: 'percent' });")).toEqual([
      '1:Intl.NumberFormat',
    ]);
    expect(formats('const a = Intl.RelativeTimeFormat(undefined);')).toEqual([
      '1:Intl.RelativeTimeFormat',
    ]);
  });

  it('leaves a format that is given the locale of the person', () => {
    expect(formats('const a = d.toLocaleDateString(locale, { dateStyle: "medium" });')).toEqual([]);
    expect(formats('const a = new Intl.DateTimeFormat(locale, { dateStyle: "short" });')).toEqual(
      [],
    );
    expect(formats('const a = new Intl.NumberFormat(locale);')).toEqual([]);
  });

  it('leaves the lookup of the time zone of the machine, and the sort order of the browser', () => {
    expect(formats('const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;')).toEqual([]);
    expect(formats('const c = new Intl.Collator(undefined, { numeric: true });')).toEqual([]);
  });

  it('gives the line of each one', () => {
    expect(formats('const a = 1;\n\nconst b = d.toLocaleString();')).toEqual(['3:toLocaleString']);
  });
});
