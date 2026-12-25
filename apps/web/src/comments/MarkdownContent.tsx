// The one renderer of Markdown that other people wrote (comments, documents, and later descriptions). It renders what
// Markdown means and nothing else: no raw HTML (it is dropped, not escaped into view), links only to http, https and mailto
// opened with `noopener noreferrer` and no referrer, an image shown as the link text of its alt (nothing is fetched on
// reading, so no remote image can report who read it) except a file of this workspace written as `embed:<uuid>`, which is
// shown from the server's own address (see `EmbeddedFile.tsx`), task boxes that cannot be ticked. There is no
// `dangerouslySetInnerHTML` anywhere. An `@handle` and an identifier such as `ENG-12` are plain text beside the words; they
// are drawn as a highlight and as a link inside the app only when the reader can see the person's team and the issue's.
import { type ComponentProps, type MouseEvent, type ReactNode, useMemo } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cx } from '../design/cx.ts';
import { navigate } from '../navigation.ts';
import { EmbeddedFileLink, EmbeddedImage, embeddedFileId } from './EmbeddedFile.tsx';
import { ISSUE_KEY, splitIssueRefs } from './issue-refs.ts';
import './comments.css';

type Plugins = NonNullable<ComponentProps<typeof Markdown>['remarkPlugins']>;
type Node = { type: string; value?: string; children?: Node[]; data?: Record<string, unknown> };

const SAFE_LINK = /^(?:https?:|mailto:)/i;
const SAFE_WEB = /^https?:/i;

/** The only addresses a link or an image may carry; anything else (relative, `javascript:`, `data:`) is dropped. */
export function safeUrl(url: string | null | undefined): string | null {
  const trimmed = (url ?? '').trim();
  return SAFE_LINK.test(trimmed) ? trimmed : null;
}

const MENTION = /(^|[^\w@./-])@([A-Za-z0-9][A-Za-z0-9._-]*)/g;
const NOT_MENTIONED = new Set([
  'link',
  'linkReference',
  'image',
  'imageReference',
  'code',
  'inlineCode',
  'html',
]);

/** Splits a text into plain parts and `@handle` spans for the handles that belong to a member. */
function splitMentions(text: string, handles: ReadonlySet<string>): Node[] | null {
  const parts: Node[] = [];
  let last = 0;
  for (const match of text.matchAll(MENTION)) {
    const lead = match[1] ?? '';
    const raw = match[2] ?? '';
    const handle = raw.replace(/[._-]+$/, '');
    if (!handles.has(handle.toLowerCase())) continue;
    const start = (match.index ?? 0) + lead.length;
    const end = start + 1 + handle.length;
    if (start > last) parts.push({ type: 'text', value: text.slice(last, start) });
    parts.push({
      type: 'strong',
      data: { hName: 'span', hProperties: { className: ['md-mention'] } },
      children: [{ type: 'text', value: text.slice(start, end) }],
    });
    last = end;
  }
  if (parts.length === 0) return null;
  if (last < text.length) parts.push({ type: 'text', value: text.slice(last) });
  return parts;
}

/** A plugin that cuts the text nodes it is not forbidden to touch with `split`, which gives the nodes to put instead. */
function remarkSplitting(split: (text: string) => Node[] | null): Plugins[number] {
  const walk = (node: Node) => {
    if (!node.children || NOT_MENTIONED.has(node.type)) return;
    const next: Node[] = [];
    for (const child of node.children) {
      const parts = child.type === 'text' ? split(child.value ?? '') : null;
      if (parts) next.push(...parts);
      else {
        walk(child);
        next.push(child);
      }
    }
    node.children = next;
  };
  return () => (tree: Node) => walk(tree);
}

const remarkMentions = (handles: ReadonlySet<string>) =>
  remarkSplitting((text) => splitMentions(text, handles));

/** The identifiers of visible teams become a span carrying the identifier; the renderer below draws it as a link. */
const remarkIssueRefs = (keys: ReadonlySet<string>) =>
  remarkSplitting((text) => {
    const parts = splitIssueRefs(text, keys);
    return (
      parts?.map(
        (part): Node =>
          part.ref
            ? {
                type: 'strong',
                data: { hName: 'span', hProperties: { dataIssueRef: part.text } },
                children: [{ type: 'text', value: part.text }],
              }
            : { type: 'text', value: part.text },
      ) ?? null
    );
  });

/** What a link or an image may carry: a web address, or a strict `embed:<uuid>`; anything else is dropped. */
const allowedUrl = (url: string) => (embeddedFileId(url) ? url.trim() : safeUrl(url));

function Link({ href, children }: { href?: string; children?: ReactNode }) {
  const embedded = embeddedFileId(href);
  if (embedded) return <EmbeddedFileLink id={embedded}>{children}</EmbeddedFileLink>;
  const safe = safeUrl(href);
  if (!safe) return <span>{children}</span>;
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      {children}
    </a>
  );
}

/** An image is never loaded: it reads as a link to it when its address is a web one, else as its alt text. */
function Picture({ src, alt }: { src?: string | Blob; alt?: string }) {
  const address = typeof src === 'string' ? src.trim() : '';
  const embedded = embeddedFileId(address);
  if (embedded) return <EmbeddedImage id={embedded} alt={alt ?? ''} />;
  const label = alt || address;
  if (!SAFE_WEB.test(address)) return <span>{alt}</span>;
  return <Link href={address}>{label}</Link>;
}

/** An identifier drawn as a link to the issue; a plain click goes there through the app, a modified one is the browser's. */
function IssueRef({ identifier }: { identifier: string }) {
  const href = `/issues/${identifier}`;
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  };
  return (
    <a className="md-issue-ref" href={href} onClick={open}>
      {identifier}
    </a>
  );
}

/** The span the identifier plugin leaves; any other span (a mention) stays a span. The address is built here, never read. */
function Span({ children, className, ...rest }: ComponentProps<'span'> & { node?: unknown }) {
  const identifier = (rest as { 'data-issue-ref'?: unknown })['data-issue-ref'];
  if (typeof identifier === 'string' && ISSUE_KEY.test(identifier)) {
    return <IssueRef identifier={identifier} />;
  }
  return <span className={className}>{children}</span>;
}

const COMPONENTS = { a: Link, img: Picture, span: Span };

export function MarkdownContent({
  source,
  className,
  mentions,
  issueKeys,
}: {
  source: string;
  className?: string;
  /** Lower-case handles of the people the text may name: an `@handle` that matches one is highlighted. */
  mentions?: ReadonlySet<string> | undefined;
  /** Upper-case keys of the teams the reader can see: an identifier such as `ENG-12` of one of them is a link. */
  issueKeys?: ReadonlySet<string> | undefined;
}) {
  const plugins = useMemo<Plugins>(() => {
    const list: Plugins = [remarkGfm];
    if (mentions && mentions.size > 0) list.push(remarkMentions(mentions));
    if (issueKeys && issueKeys.size > 0) list.push(remarkIssueRefs(issueKeys));
    return list;
  }, [mentions, issueKeys]);
  return (
    <div className={cx('md', className)}>
      <Markdown remarkPlugins={plugins} skipHtml urlTransform={allowedUrl} components={COMPONENTS}>
        {source}
      </Markdown>
    </div>
  );
}
