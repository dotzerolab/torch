import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOGUE } from './catalogue/index.ts';
import {
  CUT_MARK,
  LIST_TEXT_MIN,
  LIST_TEXT_TOTAL,
  listShare,
  listText,
  type WholeTextTool,
} from './list-text.ts';

const WHOLE: WholeTextTool[] = ['issue_get', 'project_get', 'handoff_get'];
const texts = (count: number, text = 'x') => Array.from({ length: count }, () => text);

describe('the share of each long text of a list', () => {
  it('the total is divided among the texts the answer holds', () => {
    expect(LIST_TEXT_TOTAL).toBe(100_000);
    for (const [count, share] of [
      [1, 100_000],
      [10, 10_000],
      [25, 4000],
      [100, 1000],
      [250, 400],
    ] as const) {
      expect(listShare(texts(count)), String(count)).toBe(share);
    }
  });

  it('never under the least, however many there are', () => {
    expect(listShare(texts(500))).toBe(LIST_TEXT_MIN);
    expect(listShare(texts(5000))).toBe(LIST_TEXT_MIN);
    expect(LIST_TEXT_MIN).toBe(200);
  });

  it('an empty text is no text: it takes no part of the total', () => {
    expect(listShare([...texts(10), ...texts(90, '')])).toBe(10_000);
    expect(listShare([])).toBe(LIST_TEXT_TOTAL);
    expect(listShare(texts(3, ''))).toBe(LIST_TEXT_TOTAL);
  });
});

describe('the text of an item in a list', () => {
  it('a text of its share or shorter is left as it is', () => {
    for (const text of ['', 'short', 'x'.repeat(200)]) {
      expect(listText(text, 200, 'issue_get')).toBe(text);
    }
  });

  it('a longer text is cut at its share, with a mark that names the tool that has it whole', () => {
    for (const tool of WHOLE) {
      expect(listText(`${'x'.repeat(200)}the rest`, 200, tool)).toBe(
        `${'x'.repeat(200)}… [cut: ${tool} has the whole text]`,
      );
    }
  });

  it('a character made of two halves is not split at the end', () => {
    const cut = listText(`${'x'.repeat(199)}\u{1F600}${'y'.repeat(10)}`, 200, 'issue_get');
    expect(cut.startsWith(`${'x'.repeat(199)}… [cut`)).toBe(true);
    expect(cut.isWellFormed()).toBe(true);
  });

  it('the pattern of the mark finds the mark of every tool, wherever it stands', () => {
    for (const tool of WHOLE) {
      const cut = listText('x'.repeat(300), 200, tool);
      expect(CUT_MARK.exec(cut)?.[1]).toBe(tool);
      expect(CUT_MARK.exec(`Before. ${cut} After.`)?.[1]).toBe(tool);
    }
    for (const plain of ['', '[cut]', '… [cut: the rest is elsewhere]', 'issue_get has it']) {
      expect(CUT_MARK.test(plain), plain).toBe(false);
    }
  });
});

describe('what the tools and the guide say about the cut', () => {
  it('the guide says how the total is shared and shows the mark', () => {
    const guide = readFileSync(new URL('../../../docs/mcp.md', import.meta.url), 'utf8');
    expect(guide).toContain('100,000 characters');
    expect(guide).toContain('never under 200');
    expect(guide).toContain(listText('x'.repeat(201), 200, 'issue_get').slice(200));
  });

  it('every tool that lists texts says that more objects mean shorter texts, and where the whole one is', () => {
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
      expect(tool.description, tool.name).toContain(
        'the more objects an answer holds, the shorter each long text',
      );
      expect(tool.description, tool.name).toMatch(/(issue_get|project_get|handoff_get)/);
      // No number: the text stays true whatever the share of an answer comes to.
      expect(tool.description, tool.name).not.toMatch(/\d+ characters/);
    }
  });
});
