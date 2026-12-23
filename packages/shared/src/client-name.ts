// The name a connecting client gives itself is shown to people on the consent page, so it is cleaned first: no control,
// bidirectional or zero-width characters (they can reorder or hide text), whitespace collapsed, at most 64 characters.

const FALLBACK_NAME = 'MCP client';
const MAX_NAME_CODE_POINTS = 64;

export function sanitizeClientName(raw: unknown): string {
  if (typeof raw !== 'string') return FALLBACK_NAME;
  // \p{Cf}: bidirectional marks and isolates, zero-width characters, soft hyphen, byte order mark. \p{Cc}: controls (tab
  // and newline count as whitespace and become a space first). \p{Cs}: unpaired surrogates, which no renderer wants.
  const cleaned = raw
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\p{Cc}/gu, '');
  const cut = [...cleaned.trim()].slice(0, MAX_NAME_CODE_POINTS).join('').trim();
  return cut === '' ? FALLBACK_NAME : cut;
}
