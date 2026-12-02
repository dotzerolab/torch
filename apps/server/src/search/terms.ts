// What a search statement may carry of the text a person typed. Every field here is bound to the statement as a
// parameter, never spliced into SQL; the term builder still removes everything the text-search grammar or LIKE would read
// as an operator, so a bound value cannot turn into a syntax error either.

/** Terms of the full-text query: more would only slow the statement down and match less. */
const MAX_TERMS = 8;
/** Characters of one term. */
const MAX_TERM_LENGTH = 64;
/** The shortest text that is matched as a substring of the title. */
const MIN_LIKE_LENGTH = 3;
/** Letters and digits the text needs before a typo-tolerant match is tried. */
const MIN_TYPO_LETTERS = 4;

export type SearchTerms = {
  /** `term:* & term:*` for `to_tsquery('simple', ...)`: terms of letters and digits only. Null when none is left. */
  tsquery: string | null;
  /** The text with `\`, `%` and `_` escaped, for `ILIKE '%...%' ESCAPE '\'`. Null under three characters. */
  like: string | null;
  /** `KEY-12`: the team key (upper case) and the issue number. */
  identifier: { key: string; number: number } | null;
  /** The whole text is a number of at most nine digits. */
  digits: number | null;
  /** The cleaned text, for the trigram match on the title. Null when it holds fewer than four letters or digits. */
  typo: string | null;
};

const IDENTIFIER = /^([A-Za-z][A-Za-z0-9]{0,6})-(\d{1,9})$/;
const DIGITS = /^\d{1,9}$/;

/** Control characters out (a tab or a line break becomes a space), compatibility forms folded, spaces collapsed. */
function clean(text: string): string {
  return text
    .replace(/[\t\n\r\f\v]/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim();
}

const cut = (term: string): string => Array.from(term).slice(0, MAX_TERM_LENGTH).join('');

export function searchTerms(q: string): SearchTerms {
  const text = clean(q);
  const terms = text
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 0)
    .slice(0, MAX_TERMS)
    .map((term) => cut(term).toLowerCase());
  const letters = Array.from(text).filter((char) => /[\p{L}\p{N}]/u.test(char)).length;
  const found = IDENTIFIER.exec(text);
  return {
    tsquery: terms.length > 0 ? terms.map((term) => `${term}:*`).join(' & ') : null,
    like:
      Array.from(text).length >= MIN_LIKE_LENGTH
        ? text.replace(/[\\%_]/g, (char) => `\\${char}`)
        : null,
    identifier: found
      ? { key: (found[1] as string).toUpperCase(), number: Number(found[2]) }
      : null,
    digits: DIGITS.test(text) ? Number(text) : null,
    typo: letters >= MIN_TYPO_LETTERS ? text : null,
  };
}
