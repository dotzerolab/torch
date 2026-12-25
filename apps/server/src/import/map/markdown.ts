// Rewrites what a text of the source says about other things, so it reads right here: files become `embed:<id>`
// (a file the import copies), addresses of issues and people become identifiers and @handles, and a collapsible
// section becomes a bold line. Everything else is left byte for byte, and nothing inside code is ever touched.
//
// One scanner over the text, from left to right, with no backtracking over what it has already read: a hostile text
// (50,000 brackets, backticks or plus signs) costs the same per character as any other. Every search that could
// start again from each character (the next `]`, the next closing parenthesis, the next backtick run of a width) is
// remembered, so a failed search is not repeated. Pure.
import type { EmbeddedFileOwnerType } from '@torch/shared/db/schema';
import { importedId } from '../ids.ts';

export type FileOwner = { type: EmbeddedFileOwnerType; externalId: string; id: string };

export type MarkdownContext = {
  workspaceId: string;
  /** The object whose text this is: the files found in it belong to it. */
  owner: FileOwner;
  /** The workspace names the source's addresses use: the current one and the earlier ones. */
  orgUrlKeys: readonly string[];
  /** Hosts the source keeps uploaded files on. The real one only; a stand-in for tests is named by the test. */
  fileHosts?: readonly string[];
  /** Identifier (also an earlier one) to the identifier the issue has now, for the issues that are imported. */
  identifiers: ReadonlyMap<string, string>;
  /** Display names and profile slugs to the handle here. */
  handles: ReadonlyMap<string, string>;
};

export type RewrittenText = {
  text: string;
  files: { id: string; sourceKey: string }[];
  unresolved: number;
};

const DEFAULT_FILE_HOSTS: readonly string[] = ['uploads.linear.app'];

/** The id of the row of a file: it depends on the object that holds it, so two objects never share a row. */
export function embeddedFileId(workspaceId: string, owner: FileOwner, sourceKey: string): string {
  return importedId(workspaceId, 'embedded_file', `${owner.type}/${owner.externalId}/${sourceKey}`);
}

// ---------------------------------------------------------------- names (a trie, so a long list costs nothing per `@`)

type Trie = { next: Map<string, Trie>; handle?: string };
const TRIES = new WeakMap<ReadonlyMap<string, string>, { root: Trie; longest: number }>();

function trieOf(handles: ReadonlyMap<string, string>): { root: Trie; longest: number } {
  const cached = TRIES.get(handles);
  if (cached) return cached;
  const root: Trie = { next: new Map() };
  let longest = 0;
  for (const [name, handle] of handles) {
    const key = name.trim().toLowerCase();
    if (key === '' || handle === '') continue;
    longest = Math.max(longest, key.length);
    let node = root;
    for (const ch of key) {
      let child = node.next.get(ch);
      if (!child) {
        child = { next: new Map() };
        node.next.set(ch, child);
      }
      node = child;
    }
    node.handle = handle;
  }
  const built = { root, longest };
  TRIES.set(handles, built);
  return built;
}

const WORD_BEFORE_AT = /[\p{L}\p{N}_.@-]/u;
const WORD_AFTER_NAME = /[\p{L}\p{N}_-]/u;

// ---------------------------------------------------------------- the scanner

/** `ch` found at or after `from`, remembering the last answer: a search that failed once fails at once from then on. */
function memoSearch(find: (from: number) => number): (from: number) => number {
  let askedFrom = -1;
  let answer = -1;
  return (from) => {
    if (askedFrom !== -1 && from >= askedFrom && (answer === -1 || from <= answer)) return answer;
    askedFrom = from;
    answer = find(from);
    return answer;
  };
}

const ALTERNATIVES = /`+|\[|@|https?:\/\/|^\+\+\+(?=[ \r]|$)|\n/gm;
const PUNCTUATION_AT_END = /[.,;:!?'*_]+$/;
const ISSUE_URL =
  /^https:\/\/linear\.app\/([^/?#]+)\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#].*)?$/s;
const PROFILE_URL = /^https:\/\/linear\.app\/([^/?#]+)\/profiles\/([^/?#]+)(?:[/?#].*)?$/s;

type Found =
  | { kind: 'file'; sourceKey: string }
  | { kind: 'issue'; identifier: string }
  | { kind: 'profile'; handle: string }
  | { kind: 'unresolved' };

function rewriteRegion(
  s: string,
  ctx: MarkdownContext,
  files: Map<string, { id: string; sourceKey: string }>,
  count: { unresolved: number },
): string {
  const hosts = ctx.fileHosts ?? DEFAULT_FILE_HOSTS;
  const orgKeys = ctx.orgUrlKeys.map((k) => k.toLowerCase());
  const tries = trieOf(ctx.handles);
  const lowerHandles = new Map<string, string>();
  for (const [name, handle] of ctx.handles) lowerHandles.set(name.trim().toLowerCase(), handle);

  // Backtick runs by width: a span closes at the next run of exactly the same width.
  const runs = new Map<number, number[]>();
  for (const m of s.matchAll(/`+/g)) {
    const list = runs.get(m[0].length);
    if (list) list.push(m.index);
    else runs.set(m[0].length, [m.index]);
  }
  const cursor = new Map<number, number>();
  const closerOf = (width: number, after: number): number => {
    const list = runs.get(width);
    if (!list) return -1;
    let at = cursor.get(width) ?? 0;
    while (at < list.length && (list[at] as number) <= after) at++;
    cursor.set(width, at);
    return at < list.length ? (list[at] as number) : -1;
  };

  const nextClose = memoSearch((from) => s.indexOf(']', from));
  const nextOpen = memoSearch((from) => s.indexOf('[', from));
  const nextDestEnd = memoSearch((from) => {
    for (let i = from; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 41 /* ) */ || c === 32 || (c >= 9 && c <= 13)) return i;
    }
    return -1;
  });
  const nextAngleClose = memoSearch((from) => s.indexOf('>', from));
  const nextQuote = memoSearch((from) => s.indexOf('"', from));

  const classify = (url: string): Found | null => {
    // A file: https, one of the hosts we copy from, a path.
    const file = /^(https?):\/\/([^/?#@\s]+)(\/[^?#\s]*)(?:[?#].*)?$/s.exec(url);
    if (file) {
      const [, scheme, host, path] = file as unknown as [string, string, string, string];
      const local = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
      if (hosts.includes(host) && (scheme === 'https' || local) && path.length > 1) {
        return { kind: 'file', sourceKey: `${scheme}://${host}${path}` };
      }
    }
    const issue = ISSUE_URL.exec(url);
    if (issue && orgKeys.includes((issue[1] as string).toLowerCase())) {
      const current = ctx.identifiers.get((issue[2] as string).toUpperCase());
      if (current !== undefined) return { kind: 'issue', identifier: current };
      count.unresolved++;
      return { kind: 'unresolved' };
    }
    const profile = PROFILE_URL.exec(url);
    if (profile && orgKeys.includes((profile[1] as string).toLowerCase())) {
      let slug = profile[2] as string;
      try {
        slug = decodeURIComponent(slug);
      } catch {
        // keep the raw slug
      }
      const handle = lowerHandles.get(slug.toLowerCase());
      if (handle !== undefined) return { kind: 'profile', handle };
      count.unresolved++;
      return { kind: 'unresolved' };
    }
    return null;
  };

  const embedOf = (sourceKey: string): string => {
    let file = files.get(sourceKey);
    if (!file) {
      file = { id: embeddedFileId(ctx.workspaceId, ctx.owner, sourceKey), sourceKey };
      files.set(sourceKey, file);
    }
    return `embed:${file.id}`;
  };

  /** What a link to a thing reads as, given the text it was shown with. `null`: leave it as it is. */
  const asLink = (found: Found, label: string, image: boolean, url: string): string | null => {
    if (found.kind === 'file') return null; // handled by the caller: only the address changes
    if (found.kind === 'unresolved' || image) return null;
    const shown = label.trim();
    if (found.kind === 'issue') {
      const same =
        shown === '' ||
        shown === url ||
        shown.toUpperCase() === found.identifier.toUpperCase() ||
        ISSUE_URL.test(shown);
      return same ? found.identifier : `${label} (${found.identifier})`;
    }
    const slug = (PROFILE_URL.exec(url)?.[2] ?? '').toLowerCase();
    const same =
      shown === '' || shown === url || shown.startsWith('@') || shown.toLowerCase() === slug;
    return same ? `@${found.handle}` : `${label} (@${found.handle})`;
  };

  const out: string[] = [];
  let last = 0;
  let pendingBold = false;
  const re = new RegExp(ALTERNATIVES.source, ALTERNATIVES.flags);

  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    const i = m.index;
    const token = m[0];
    const first = token.charCodeAt(0);

    if (first === 96 /* ` */) {
      const closer = closerOf(token.length, i);
      if (closer !== -1) re.lastIndex = closer + token.length;
      continue;
    }

    if (first === 10 /* \n */) {
      if (pendingBold) {
        const at = i > 0 && s.charCodeAt(i - 1) === 13 ? i - 1 : i;
        out.push(s.slice(last, at), '**');
        last = at;
        pendingBold = false;
      }
      continue;
    }

    if (first === 43 /* + */) {
      // `+++` at the start of a line: a title opens a section, nothing after it closes one.
      let end = i + 3;
      while (end < s.length && s.charCodeAt(end) === 32) end++;
      const lineEnd = s.indexOf('\n', end);
      const rest = s.slice(end, lineEnd === -1 ? s.length : lineEnd).replace(/\r$/, '');
      if (rest === '') {
        // The closing line (or an opening without a title): the line goes with its line break.
        out.push(s.slice(last, i));
        last = lineEnd === -1 ? s.length : lineEnd + 1;
        re.lastIndex = last;
      } else if (s.charCodeAt(i + 3) === 32) {
        out.push(s.slice(last, i), '**');
        last = i + 4;
        pendingBold = true;
        re.lastIndex = last;
      }
      continue;
    }

    if (first === 91 /* [ */) {
      const close = nextClose(i + 1);
      if (close === -1) continue;
      const open = nextOpen(i + 1);
      if (open !== -1 && open < close) continue; // a bracket inside: the inner one may be the link
      if (s.charCodeAt(close + 1) !== 40 /* ( */) continue;
      let at = close + 2;
      let destStart = at;
      let destEnd: number;
      if (s.charCodeAt(at) === 60 /* < */) {
        destStart = at + 1;
        destEnd = nextAngleClose(destStart);
        if (destEnd === -1) continue;
        at = destEnd + 1;
      } else {
        destEnd = nextDestEnd(at);
        if (destEnd === -1 || destEnd === at) continue;
        at = destEnd;
      }
      // An optional title, then the closing parenthesis.
      let end = at;
      while (end < s.length && /[ \t]/.test(s[end] as string)) end++;
      if (s.charCodeAt(end) === 34 /* " */) {
        const quote = nextQuote(end + 1);
        if (quote === -1) continue;
        end = quote + 1;
        while (end < s.length && /[ \t]/.test(s[end] as string)) end++;
      }
      if (s.charCodeAt(end) !== 41 /* ) */) continue;
      const url = s.slice(destStart, destEnd);
      const found = classify(url);
      if (!found) {
        re.lastIndex = end + 1;
        continue;
      }
      const image = i > 0 && s.charCodeAt(i - 1) === 33; /* ! */
      const start = image ? i - 1 : i;
      const label = s.slice(i + 1, close);
      if (found.kind === 'file') {
        const shown = label.trim() === url ? 'file' : label;
        out.push(
          s.slice(last, start),
          image ? '!' : '',
          `[${shown}](${embedOf(found.sourceKey)}${s.slice(at, end)})`,
        );
        last = end + 1;
        re.lastIndex = last;
        continue;
      }
      const replacement = asLink(found, label, image, url);
      if (replacement !== null) {
        out.push(s.slice(last, start), replacement);
        last = end + 1;
      }
      re.lastIndex = end + 1;
      continue;
    }

    if (first === 64 /* @ */) {
      if (i > 0 && WORD_BEFORE_AT.test(s[i - 1] as string)) continue;
      if (tries.longest === 0) continue;
      const window = s.slice(i + 1, i + 1 + tries.longest + 1);
      const lower = window.toLowerCase();
      if (lower.length !== window.length) continue;
      let node = tries.root;
      let matched = -1;
      let handle = '';
      for (let k = 0; k < lower.length; k++) {
        const child = node.next.get(lower[k] as string);
        if (!child) break;
        node = child;
        if (node.handle !== undefined) {
          const after = s[i + 1 + k + 1];
          if (after === undefined || !WORD_AFTER_NAME.test(after)) {
            matched = k + 1;
            handle = node.handle;
          }
        }
      }
      if (matched > 0) {
        out.push(s.slice(last, i), `@${handle}`);
        last = i + 1 + matched;
        re.lastIndex = last;
      }
      continue;
    }

    // A bare address.
    if (i > 0) {
      const before = s.charCodeAt(i - 1);
      // Inside a word, or already the destination of a link that was not read as one: not ours.
      if (/[\p{L}\p{N}]/u.test(s[i - 1] as string)) continue;
      if (before === 40 && i > 1 && s.charCodeAt(i - 2) === 93) continue;
    }
    let end = i;
    let depth = 0;
    scan: for (; end < s.length; end++) {
      switch (s.charCodeAt(end)) {
        case 40:
          depth++;
          break;
        case 41:
          if (depth === 0) break scan;
          depth--;
          break;
        case 60:
        case 62:
        case 34:
        case 96:
        case 93:
        case 32:
        case 9:
        case 10:
        case 13:
          break scan;
        default:
      }
    }
    let token2 = s.slice(i, end);
    const trimmed = token2.replace(PUNCTUATION_AT_END, '');
    end -= token2.length - trimmed.length;
    token2 = trimmed;
    re.lastIndex = Math.max(end, i + 1);
    const found = classify(token2);
    if (!found || found.kind === 'unresolved') continue;
    let start = i;
    let stop = end;
    if (s.charCodeAt(i - 1) === 60 && s.charCodeAt(end) === 62) {
      start = i - 1;
      stop = end + 1;
    }
    let replacement: string;
    if (found.kind === 'file') replacement = `[file](${embedOf(found.sourceKey)})`;
    else if (found.kind === 'issue') replacement = found.identifier;
    else replacement = `@${found.handle}`;
    out.push(s.slice(last, start), replacement);
    last = stop;
    re.lastIndex = stop;
  }

  if (last === 0 && out.length === 0) return pendingBold ? `${s}**` : s;
  out.push(s.slice(last));
  if (pendingBold) out.push('**');
  return out.join('');
}

/** `[start, end, isCode]` ranges: fenced blocks (``` or ~~~, an unclosed one runs to the end) and the text between. */
function ranges(text: string): [number, number, boolean][] {
  const result: [number, number, boolean][] = [];
  const n = text.length;
  let i = 0;
  let segStart = 0;
  let fence: string | null = null;
  while (i < n) {
    const nl = text.indexOf('\n', i);
    const lineEnd = nl === -1 ? n : nl + 1;
    let k = i;
    while (k < lineEnd && /\s/.test(text[k] as string) && text[k] !== '\n') k++;
    const c = text[k];
    let marker: string | null = null;
    if (c === '`' || c === '~') {
      let run = 0;
      while (k + run < lineEnd && text[k + run] === c) run++;
      if (run >= 3) marker = c;
    }
    if (fence === null) {
      if (marker) {
        if (segStart < i) result.push([segStart, i, false]);
        segStart = i;
        fence = marker;
      }
    } else if (marker === fence) {
      result.push([segStart, lineEnd, true]);
      segStart = lineEnd;
      fence = null;
    }
    i = lineEnd;
  }
  if (segStart < n) result.push([segStart, n, fence !== null]);
  return result;
}

export function rewriteMarkdown(text: string, ctx: MarkdownContext): RewrittenText {
  if (typeof text !== 'string' || text === '') return { text: '', files: [], unresolved: 0 };
  const files = new Map<string, { id: string; sourceKey: string }>();
  const count = { unresolved: 0 };
  const pieces: string[] = [];
  for (const [start, end, code] of ranges(text)) {
    const part = text.slice(start, end);
    pieces.push(code ? part : rewriteRegion(part, ctx, files, count));
  }
  return { text: pieces.join(''), files: [...files.values()], unresolved: count.unresolved };
}
