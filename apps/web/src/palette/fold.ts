/** Text as a person compares it: lower case, without accents (`Caffè` and `caffe` are the same word). */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** True when every word of `query` begins a word of `text`, or sits inside the identifier-like text. */
export function containsWords(text: string, query: string): boolean {
  const haystack = fold(text);
  const words = fold(query).split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((word) => haystack.includes(word));
}
