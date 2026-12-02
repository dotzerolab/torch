// The commands of the `/` menu: each inserts plain Markdown, which `MarkdownContent` renders, in place of the typed `/word`.
// Keywords are English shorthand (`h1`, `todo`, `hr`) matched next to the words of the translated label.
import { fold } from '../palette/fold.ts';

export type SlashCommand = {
  id: string;
  /** Catalog key of the label shown in the menu. */
  labelKey: string;
  /** Extra words the command is found by, lower case. */
  keywords: string[];
  /** What replaces the typed `/word`. */
  insert: string;
  /** Characters into `insert` where the caret goes; after it when absent. */
  caretOffset?: number;
};

export const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'heading1', labelKey: 'editor.slash.heading1', keywords: ['h1', 'title'], insert: '# ' },
  {
    id: 'heading2',
    labelKey: 'editor.slash.heading2',
    keywords: ['h2', 'subtitle'],
    insert: '## ',
  },
  { id: 'heading3', labelKey: 'editor.slash.heading3', keywords: ['h3'], insert: '### ' },
  { id: 'bullet', labelKey: 'editor.slash.bullet', keywords: ['ul', 'unordered'], insert: '- ' },
  { id: 'numbered', labelKey: 'editor.slash.numbered', keywords: ['ol', 'ordered'], insert: '1. ' },
  {
    id: 'checklist',
    labelKey: 'editor.slash.checklist',
    keywords: ['check', 'todo', 'task'],
    insert: '- [ ] ',
  },
  { id: 'quote', labelKey: 'editor.slash.quote', keywords: ['blockquote'], insert: '> ' },
  {
    id: 'code',
    labelKey: 'editor.slash.code',
    keywords: ['fence', 'snippet'],
    insert: '```\n\n```',
    caretOffset: 4,
  },
  {
    id: 'divider',
    labelKey: 'editor.slash.divider',
    keywords: ['hr', 'rule', 'line'],
    // A blank line first, so the rule never turns the line above it into a heading.
    insert: '\n---\n',
  },
  {
    id: 'table',
    labelKey: 'editor.slash.table',
    keywords: ['grid'],
    insert: '| A | B |\n| --- | --- |\n|  |  |\n|  |  |\n',
  },
  {
    id: 'link',
    labelKey: 'editor.slash.link',
    keywords: ['url', 'anchor'],
    insert: '[](https://)',
    caretOffset: 1,
  },
  { id: 'mention', labelKey: 'editor.slash.mention', keywords: ['person', 'user'], insert: '@' },
  { id: 'issue', labelKey: 'editor.slash.issue', keywords: ['ref', 'reference'], insert: '#' },
];

const words = (text: string): string[] =>
  fold(text)
    .split(/[\s/-]+/)
    .filter(Boolean);

/** The commands whose label or keywords have a word that starts with `query`; all of them for an empty query. */
export function matchSlashCommands(
  query: string,
  labelOf: (key: string) => string,
): SlashCommand[] {
  const wanted = fold(query).trim();
  if (wanted === '') return SLASH_COMMANDS;
  return SLASH_COMMANDS.filter((command) =>
    [...words(labelOf(command.labelKey)), ...command.keywords].some((word) =>
      word.startsWith(wanted),
    ),
  );
}
