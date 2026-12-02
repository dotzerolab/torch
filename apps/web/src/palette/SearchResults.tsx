// The rows of the palette that come from search: one per issue found, with where the words were found shown as text.
import type { SearchHitDto, SearchSnippet } from '@torch/shared/search';
import { Command } from 'cmdk';
import { Badge } from '../design/components/Badge.tsx';
import { useT } from '../design/locale.tsx';
import { StateDot } from '../issues/icons.tsx';
import { splitMarks } from './marks.ts';

/** A snippet as text nodes, with `<mark>` around the marked ranges. Never HTML: whatever the text holds stays text. */
export function Snippet({ snippet }: { snippet: SearchSnippet }) {
  return (
    <span className="palette-hit__snippet">
      {splitMarks(snippet).map((part) =>
        part.mark ? <mark key={part.start}>{part.text}</mark> : part.text,
      )}
    </span>
  );
}

export function SearchResults({
  hits,
  onSelect,
}: {
  hits: readonly SearchHitDto[];
  onSelect: (hit: SearchHitDto) => void;
}) {
  const t = useT();
  return hits.map((hit) => (
    <Command.Item
      key={hit.id}
      value={hit.id}
      className="palette-hit"
      onSelect={() => onSelect(hit)}
    >
      <span className="palette-hit__line">
        <StateDot color={hit.state.color ?? 'var(--state-backlog)'} />
        <span className="palette-hit__id">{hit.identifier}</span>
        <span className="palette-hit__title">{hit.title}</span>
        {hit.archived ? <Badge>{t('palette.archived')}</Badge> : null}
      </span>
      {hit.snippet ? <Snippet snippet={hit.snippet} /> : null}
    </Command.Item>
  ));
}
