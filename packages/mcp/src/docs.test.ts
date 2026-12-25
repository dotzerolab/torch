// docs/mcp.md is what the people who connect a client read: its table of tools must be the catalogue, tool for tool, with
// the scope each one needs. A tool added without a row, a row for a tool that is gone and a wrong scope all fail here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOGUE } from './catalogue/index.ts';

const text = readFileSync(new URL('../../../docs/mcp.md', import.meta.url), 'utf8');
const section = text.slice(text.indexOf('## The tools'), text.indexOf('## Limits'));
const rows = [...section.matchAll(/^\| `([a-z_]+)` \| (read|write|handoffs) \| (.+) \|$/gm)].map(
  (found) => ({ name: found[1] as string, scope: found[2] as string }),
);

describe('docs/mcp.md', () => {
  it('lists every tool of the catalogue once, with its scope', () => {
    expect(rows.map((row) => row.name).sort()).toEqual(CATALOGUE.map((tool) => tool.name).sort());
    for (const tool of CATALOGUE) {
      expect(rows.find((row) => row.name === tool.name)?.scope, tool.name).toBe(tool.scope);
    }
  });

  it('says that the count of tools is the catalogue', () => {
    expect(section).toContain(`${CATALOGUE.length} tools`);
  });
});
