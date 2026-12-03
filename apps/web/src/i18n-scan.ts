// What `i18n-hardcoded.test.ts` looks for in the source of the web app, read with the TypeScript compiler (no running
// code): words typed into JSX or into an attribute a screen reader reads out, which a person who reads Italian would see in
// English, and dates and numbers formatted without the language of the person. Test-only: nothing imports this file.
import ts from 'typescript';

export type Finding = { path: string; line: number; found: string };

/** The attributes a person reads or hears: every one of them takes text from the catalog. */
const TEXT_ATTRIBUTES = new Set(['aria-label', 'placeholder', 'title', 'alt', 'label']);
/** Names of keys on a keyboard: they are printed on the keys, not translated. */
const KEY_CAPS = new Set(['Esc', 'Tab', 'Enter', 'Shift', 'Ctrl', 'Alt']);
const LETTER = /\p{L}/u;

/** The `Intl` formats whose text depends on a language. `Collator` only orders, in the order of the browser's language. */
const LOCALE_FORMATS = new Set([
  'DateTimeFormat',
  'NumberFormat',
  'RelativeTimeFormat',
  'ListFormat',
  'PluralRules',
  'DisplayNames',
]);
const LOCALE_METHODS = new Set(['toLocaleDateString', 'toLocaleTimeString', 'toLocaleString']);

const kind = (path: string) => (/\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const parse = (path: string, content: string) =>
  ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, kind(path));

/** The first piece of plain text with letters inside an expression, not counting what is passed to a call (`t(...)`). */
function bareText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return LETTER.test(node.text) ? node.text : null;
  }
  if (ts.isCallExpression(node)) return null;
  if (ts.isTemplateExpression(node)) {
    const pieces = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
    const found = pieces.find((piece) => LETTER.test(piece));
    if (found !== undefined) return found;
  }
  let found: string | null = null;
  ts.forEachChild(node, (child) => {
    found ??= bareText(child);
  });
  return found;
}

export function findHardcodedText(path: string, content: string): Finding[] {
  const source = parse(path, content);
  const findings: Finding[] = [];
  const add = (node: ts.Node, found: string) =>
    findings.push({
      path,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      found,
    });

  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      const text = node.text.trim();
      if (LETTER.test(text) && !KEY_CAPS.has(text)) add(node, text);
    } else if (ts.isJsxAttribute(node) && TEXT_ATTRIBUTES.has(node.name.getText(source))) {
      const init = node.initializer;
      const found = init && ts.isJsxExpression(init) ? bareText(init.expression) : bareText(init);
      if (found !== null) add(node, found);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

/** True when the first argument says which language: anything but nothing, `undefined` and the literal `en-US`. */
function namesTheLanguage(args: readonly ts.Expression[]): boolean {
  const first = args[0];
  if (!first) return false;
  if (ts.isIdentifier(first) && first.text === 'undefined') return false;
  return !(ts.isStringLiteral(first) && first.text.toLowerCase() === 'en-us');
}

export function findLocaleFreeFormatting(path: string, content: string): Finding[] {
  const source = parse(path, content);
  const findings: Finding[] = [];
  const add = (node: ts.Node, found: string) =>
    findings.push({
      path,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      found,
    });

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      const args = node.arguments ?? [];
      if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        const isIntl = ts.isIdentifier(callee.expression) && callee.expression.text === 'Intl';
        if (LOCALE_METHODS.has(name) && !namesTheLanguage(args)) add(node, name);
        if (isIntl && LOCALE_FORMATS.has(name) && !namesTheLanguage(args)) {
          // `Intl.DateTimeFormat().resolvedOptions()` only asks the machine for its time zone.
          const parent = node.parent;
          const asksTheZone =
            ts.isPropertyAccessExpression(parent) && parent.name.text === 'resolvedOptions';
          if (!asksTheZone) add(node, `Intl.${name}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}
