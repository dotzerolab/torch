// Two helpers every email template uses on text a person typed: one for HTML, one for headers and one-line fields.

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);

// C0 and C1 controls, zero-width and direction marks, line and paragraph separators, bidirectional overrides and isolates,
// and the byte order mark: none of them belongs in a header or a subject line.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find controls
const ODD = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;

/**
 * Names and titles are typed by people: a line break would end a mail header early, so every run of whitespace, control or
 * direction character becomes one space.
 */
export const singleLine = (value: string) => value.replace(ODD, ' ').replace(/\s+/g, ' ').trim();
