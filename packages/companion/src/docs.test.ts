// docs/mcp.md tells people what the companion will not send: it must be the list the code uses.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REFUSED_FOLDERS, REFUSED_NAMES } from './refused.ts';

const text = readFileSync(new URL('../../../docs/mcp.md', import.meta.url), 'utf8');
const start = text.indexOf('## Local companion');
const section = text.slice(start, text.indexOf('\n## ', start + 3));

describe('the guide to the companion', () => {
  it('has its section', () => {
    expect(start).toBeGreaterThan(0);
  });

  it.each([...REFUSED_NAMES, ...REFUSED_FOLDERS])('names %s among what is not sent', (name) => {
    expect(section).toContain(`\`${name}\``);
  });

  it('says what a person must know before relying on it', () => {
    for (const said of [
      'by name only',
      'listed before it leaves',
      'approves by itself also confirms by itself',
      'files_confirm',
      'from the internet',
      'NO_PROXY',
      'NODE_EXTRA_CA_CERTS',
      'Windows has not been tested',
      '/mcp/companion.tgz',
      'npm uninstall -g',
    ]) {
      expect(section).toContain(said);
    }
    expect(section).not.toContain('not listed before it leaves');
  });
});
