// Which addresses this program speaks to: https anywhere, plain http only on this computer.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export const isLoopback = (url: URL): boolean => LOOPBACK.has(url.hostname);
