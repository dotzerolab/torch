// Which addresses this program speaks to: https anywhere, plain http only on this computer.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export const isLoopback = (url: URL): boolean => LOOPBACK.has(url.hostname);

/**
 * An address the instance gave for a file, or null when the companion will not use it: https, or http on this computer
 * when the instance itself is on this computer.
 */
export function transferUrl(raw: string, instance: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  const local = url.protocol === 'http:' && isLoopback(url) && isLoopback(new URL(instance));
  return local ? url : null;
}
