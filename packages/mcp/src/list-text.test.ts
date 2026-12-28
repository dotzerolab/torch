import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOGUE } from './catalogue/index.ts';
import { LIST_TEXT_MAX, listText } from './list-text.ts';

describe('the text of an item in a list', () => {
  it('a text of the limit or shorter is left as it is', () => {
    for (const text of ['', 'short', 'x'.repeat(LIST_TEXT_MAX)]) {
      expect(listText(text, 'issue_get')).toBe(text);
    }
  });

  it('a longer text is cut at the limit, with a mark that names the tool that has it whole', () => {
    for (const tool of ['issue_get', 'project_get', 'handoff_get'] as const) {
      const cut = listText(`${'x'.repeat(LIST_TEXT_MAX)}the rest`, tool);
      expect(cut).toBe(`${'x'.repeat(LIST_TEXT_MAX)}… [cut: ${tool} has the whole text]`);
    }
  });

  it('a character made of two halves is not split at the limit', () => {
    const cut = listText(`${'x'.repeat(LIST_TEXT_MAX - 1)}\u{1F600}${'y'.repeat(10)}`, 'issue_get');
    expect(cut.startsWith(`${'x'.repeat(LIST_TEXT_MAX - 1)}… [cut`)).toBe(true);
    expect(cut.isWellFormed()).toBe(true);
  });

  it('the guide says the limit and the mark', () => {
    const guide = readFileSync(new URL('../../../docs/mcp.md', import.meta.url), 'utf8');
    expect(guide).toContain(`longer than ${LIST_TEXT_MAX} characters`);
    expect(guide).toContain(
      listText('x'.repeat(LIST_TEXT_MAX + 1), 'issue_get').slice(LIST_TEXT_MAX),
    );
  });

  it('every tool that lists texts says the limit and where the whole text is', () => {
    const listing = CATALOGUE.filter((tool) => 'detail' in tool.input.shape);
    expect(listing.map((tool) => tool.name).sort()).toEqual([
      'cycle_get',
      'handoff_inbox',
      'handoff_sent',
      'issue_search',
      'project_list',
      'view_run',
    ]);
    for (const tool of listing) {
      expect(tool.description, tool.name).toContain(`${LIST_TEXT_MAX} characters`);
      expect(tool.description, tool.name).toMatch(/(issue_get|project_get|handoff_get)/);
    }
  });
});
