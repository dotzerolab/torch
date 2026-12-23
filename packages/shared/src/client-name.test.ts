import { describe, expect, it } from 'vitest';
import { sanitizeClientName } from './client-name.ts';

describe('sanitizeClientName', () => {
  it('keeps an ordinary name', () => {
    expect(sanitizeClientName('Example client')).toBe('Example client');
  });

  it('removes bidirectional and zero-width characters', () => {
    const cleaned = sanitizeClientName('Example\u202Eevil');
    expect(cleaned).toBe('Exampleevil');
    expect(cleaned).not.toContain('\u202E');
    for (const ch of ['\u200B', '\u200D', '\u2066', '\u2069', '\uFEFF', '\u061C', '\u00AD']) {
      expect(sanitizeClientName(`a${ch}b`), JSON.stringify(ch)).toBe('ab');
    }
  });

  it('removes control characters and collapses whitespace', () => {
    expect(sanitizeClientName('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeClientName('  Example \t\n  client  ')).toBe('Example client');
  });

  it('cuts to 64 code points, never in the middle of a pair', () => {
    expect(sanitizeClientName('x'.repeat(100))).toHaveLength(64);
    const emoji = sanitizeClientName('😀'.repeat(100));
    expect([...emoji]).toHaveLength(64);
    expect(emoji.endsWith('😀')).toBe(true);
  });

  it('falls back for empty and non-string input', () => {
    expect(sanitizeClientName('\n\t')).toBe('MCP client');
    expect(sanitizeClientName('\u202E\u200B')).toBe('MCP client');
    expect(sanitizeClientName('')).toBe('MCP client');
    for (const value of [undefined, null, 42, {}, ['x']]) {
      expect(sanitizeClientName(value)).toBe('MCP client');
    }
  });

  it('trims after cutting', () => {
    expect(sanitizeClientName(`${'x'.repeat(63)} yyyy`)).toBe('x'.repeat(63));
  });
});
