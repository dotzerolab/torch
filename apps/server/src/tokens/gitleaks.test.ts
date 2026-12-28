// The secret scanner knows every secret this server makes: the default rules do not know these shapes, so a kind
// without a rule of its own would be committed without a word. The secrets are made here, at run time.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { issueRefreshToken } from '../oauth/refresh-token.ts';
import { generateServiceToken } from '../v1/token-format.ts';
import { generateSecret, MEMBER_TOKEN_PREFIXES, type SecretKind } from './format.ts';

const config = readFileSync(new URL('../../../../.gitleaks.toml', import.meta.url), 'utf8');
/** The custom rules of the configuration: their expressions are plain enough to mean the same here. */
const rules = [...config.matchAll(/^regex = '''(.+)'''$/gm)].map(
  (found) => new RegExp(found[1] as string),
);

const made = (kind: SecretKind): string =>
  kind === 'refresh'
    ? issueRefreshToken(randomBytes(32), randomUUID()).secret
    : generateSecret(kind).secret;

describe('the secret scanner', () => {
  const secrets: [string, () => string][] = [
    ...(Object.keys(MEMBER_TOKEN_PREFIXES) as SecretKind[]).map((kind): [string, () => string] => [
      kind,
      () => made(kind),
    ]),
    ['service token', () => generateServiceToken().secret],
  ];

  for (const [kind, make] of secrets) {
    it(`has a rule that matches a new ${kind} secret`, () => {
      const secret = make();
      expect(rules.some((rule) => rule.test(`token: ${secret}`))).toBe(true);
    });
  }
});
