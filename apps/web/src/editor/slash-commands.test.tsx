// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { t } from '@torch/shared/i18n';
import { describe, expect, it } from 'vitest';
import { MarkdownContent } from '../comments/MarkdownContent.tsx';
import { matchSlashCommands, SLASH_COMMANDS } from './slash-commands.ts';

const label = (key: string) => t('en', key);
const italianLabel = (key: string) => t('it', key);
const ids = (query: string, say = label) => matchSlashCommands(query, say).map((c) => c.id);

describe('the list', () => {
  it('has the thirteen commands, each with an English and an Italian label', () => {
    expect(SLASH_COMMANDS.map((c) => c.id)).toEqual([
      'heading1',
      'heading2',
      'heading3',
      'bullet',
      'numbered',
      'checklist',
      'quote',
      'code',
      'divider',
      'table',
      'link',
      'mention',
      'issue',
    ]);
    for (const command of SLASH_COMMANDS) {
      expect(label(command.labelKey), command.labelKey).not.toBe(command.labelKey);
      expect(italianLabel(command.labelKey), command.labelKey).not.toBe(command.labelKey);
    }
  });

  it('keeps ids and keywords unique and lower case', () => {
    expect(new Set(SLASH_COMMANDS.map((c) => c.id)).size).toBe(SLASH_COMMANDS.length);
    for (const command of SLASH_COMMANDS) {
      for (const keyword of command.keywords) expect(keyword).toBe(keyword.toLowerCase());
    }
  });

  it('keeps the caret inside an insert only where it belongs', () => {
    for (const command of SLASH_COMMANDS) {
      if (command.caretOffset === undefined) continue;
      expect(command.caretOffset).toBeGreaterThan(0);
      expect(command.caretOffset).toBeLessThanOrEqual(command.insert.length);
    }
  });
});

describe('matching', () => {
  it('shows every command for an empty query, in list order', () => {
    expect(ids('')).toEqual(SLASH_COMMANDS.map((c) => c.id));
  });

  it('narrows by the start of a word of the label or a keyword', () => {
    expect(ids('che')).toEqual(['checklist']);
    expect(ids('h1')).toEqual(['heading1']);
    expect(ids('he')).toEqual(['heading1', 'heading2', 'heading3']);
    expect(ids('list')).toEqual(['bullet', 'numbered']);
    expect(ids('todo')).toEqual(['checklist']);
    expect(ids('hr')).toEqual(['divider']);
  });

  it('ignores case and accents', () => {
    expect(ids('CHE')).toEqual(['checklist']);
    expect(ids('citazióne')).toEqual([]);
    expect(ids('quote')).toEqual(['quote']);
  });

  it('matches the Italian labels when the labels are Italian', () => {
    expect(ids('citaz', italianLabel)).toEqual(['quote']);
    expect(ids('elenco', italianLabel)).toEqual(['bullet', 'numbered']);
  });

  it('finds nothing for a word no command has', () => {
    expect(ids('zzz')).toEqual([]);
  });
});

describe('every command inserts Markdown the renderer shows', () => {
  // A marker that opens a line needs a word after it; the two that open a menu are read after a word.
  const sample = (insert: string, id: string) =>
    ['mention', 'issue'].includes(id)
      ? `a ${insert}`
      : /\n$|\)$/.test(insert)
        ? insert
        : `${insert}x`;

  const SHOWS: Record<string, () => void> = {
    heading1: () => expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument(),
    heading2: () => expect(screen.getByRole('heading', { level: 2 })).toBeInTheDocument(),
    heading3: () => expect(screen.getByRole('heading', { level: 3 })).toBeInTheDocument(),
    bullet: () => expect(screen.getByRole('list').tagName).toBe('UL'),
    numbered: () => expect(screen.getByRole('list').tagName).toBe('OL'),
    checklist: () => expect(screen.getByRole('checkbox')).not.toBeChecked(),
    quote: () => expect(document.querySelector('blockquote')).not.toBeNull(),
    code: () => expect(document.querySelector('pre code')).not.toBeNull(),
    divider: () => expect(document.querySelector('hr')).not.toBeNull(),
    table: () => expect(screen.getByRole('table')).toBeInTheDocument(),
    link: () => expect(screen.getByRole('link')).toBeInTheDocument(),
    mention: () => expect(screen.getByText('a @')).toBeInTheDocument(),
    issue: () => expect(screen.getByText('a #')).toBeInTheDocument(),
  };

  it.each(SLASH_COMMANDS.map((c) => [c.id, c] as const))('%s', (id, command) => {
    render(<MarkdownContent source={sample(command.insert, id)} />);

    SHOWS[id]?.();
  });
});
