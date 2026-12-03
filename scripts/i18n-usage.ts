// Which catalog keys the source uses, read from the source itself (no running code): `t('a.b')`, `t(locale, 'a.b')`, a
// `labelKey: 'a.b'` property and the fixed head of a key built from a template (`t(`issue.priority.${n}`)`). A key that
// is used and missing from the English catalog is a bug the person would see as a raw key; a key nothing mentions is only
// reported, because some keys are reached through a list of names.
import ts from 'typescript';

export type SourceFile = { path: string; content: string };
export type KeyUse = { key: string; path: string; line: number };
export type PrefixUse = { prefix: string; path: string; line: number };

/** A catalog key: lower-case first segment, then at least one more segment (`shell.settings`, `issue.priority.0`). */
const KEY = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+$/;
/** The fixed head of a key built from a template, ending in the dot before the substitution. */
const HEAD = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)*\.$/;
const KEY_PROPERTY = /^(?:label|title|description|placeholder|hint|help)Key$/;

export type KeyUsage = {
  literals: KeyUse[];
  prefixes: PrefixUse[];
  /** Every key-shaped string literal in the source, and the head of every template: what the source can reach. */
  mentioned: Set<string>;
  /** The keys of a catalog nothing mentions (a key under a template's head counts as used). */
  unused(catalog: Record<string, unknown>): string[];
};

function scriptKind(path: string): ts.ScriptKind {
  if (/\.[jt]sx$/.test(path)) return ts.ScriptKind.TSX;
  return /\.[cm]?ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

export function scanKeyUsage(files: SourceFile[]): KeyUsage {
  const literals: KeyUse[] = [];
  const prefixes: PrefixUse[] = [];
  const mentioned = new Set<string>();

  for (const { path, content } of files) {
    const source = ts.createSourceFile(
      path,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(path),
    );
    const lineOf = (node: ts.Node) =>
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

    /** The key of a string literal, or the head of a template, in `node`; the way it is used decides what it is. */
    const literalOf = (node: ts.Node | undefined): { key?: string; prefix?: string } => {
      if (!node) return {};
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        KEY.test(node.text)
      ) {
        return { key: node.text };
      }
      if (ts.isTemplateExpression(node) && HEAD.test(node.head.text))
        return { prefix: node.head.text };
      return {};
    };

    const record = (node: ts.Node | undefined) => {
      const found = literalOf(node);
      if (found.key) literals.push({ key: found.key, path, line: lineOf(node as ts.Node) });
      if (found.prefix)
        prefixes.push({ prefix: found.prefix, path, line: lineOf(node as ts.Node) });
    };

    const visit = (node: ts.Node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (KEY.test(node.text)) mentioned.add(node.text);
      } else if (ts.isTemplateExpression(node) && HEAD.test(node.head.text)) {
        mentioned.add(node.head.text);
      }

      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'tn'
      ) {
        // `tn(key, count)` or `tn(locale, key, count)`: the key is the base of `key.one` and `key.other`.
        const [first, second] = node.arguments;
        const base = literalOf(first).key ? first : second;
        const key = literalOf(base).key;
        if (key) {
          for (const form of ['one', 'other']) {
            literals.push({ key: `${key}.${form}`, path, line: lineOf(node) });
            mentioned.add(`${key}.${form}`);
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 't'
      ) {
        // `t(key)` or `t(locale, key)`: the first of the two arguments that looks like a key.
        const [first, second] = node.arguments;
        const found = literalOf(first);
        record(found.key || found.prefix ? first : second);
      } else if (
        ts.isPropertyAssignment(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        KEY_PROPERTY.test(node.name.text)
      ) {
        record(node.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  return {
    literals,
    prefixes,
    mentioned,
    unused(catalog) {
      const heads = [...mentioned].filter((text) => text.endsWith('.'));
      return Object.keys(catalog).filter(
        (key) => !mentioned.has(key) && !heads.some((head) => key.startsWith(head)),
      );
    },
  };
}

/** What is used and not in the catalog: a key that is not there, and a template head with nothing under it. */
export function usageProblems(
  usage: Pick<KeyUsage, 'literals' | 'prefixes'>,
  english: Record<string, unknown>,
): { unknown: KeyUse[]; emptyPrefixes: PrefixUse[] } {
  const keys = Object.keys(english);
  return {
    unknown: usage.literals.filter((use) => !Object.hasOwn(english, use.key)),
    emptyPrefixes: usage.prefixes.filter((use) => !keys.some((key) => key.startsWith(use.prefix))),
  };
}

/** The keys whose Italian text is the English one, except the texts that are the same word in both languages. */
export function untranslatedKeys(
  catalogs: { en: Record<string, string>; it: Record<string, string> },
  sameInBoth: ReadonlySet<string>,
): string[] {
  return Object.entries(catalogs.en)
    .filter(([key, english]) => {
      const italian = catalogs.it[key];
      return (
        italian !== undefined &&
        italian.trim() === english.trim() &&
        !sameInBoth.has(english.trim())
      );
    })
    .map(([key]) => key);
}
