// Arguments that do not fit a tool's schema. Left to itself the library answers them with its own plain text, unlike
// every other refusal. It takes any Standard Schema, so it is given the tool's own schema with one difference: a value
// that does not fit passes through as a `RefusedArguments`, and the tool wrapper answers it in the usual shape. The
// JSON schema a client reads is the same. The answer names the fields and, when the schema alone says why, the reason;
// never what was sent.
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { z } from 'zod';

/** A field that does not fit and, when the schema alone says why, the reason. */
export type RefusedField = { name: string; reason?: string };

/**
 * The problems whose message is made from the schema and the type of what was sent. Not an unknown key (the message
 * holds the key) and not a check of our own (its message may hold anything).
 */
const FROM_THE_SCHEMA = new Set([
  'invalid_type',
  'too_big',
  'too_small',
  'invalid_value',
  'invalid_format',
]);

export class RefusedArguments {
  readonly fields: readonly RefusedField[];
  constructor(fields: readonly RefusedField[]) {
    this.fields = fields;
  }

  get message(): string {
    if (this.fields.length === 0) return 'The arguments are not valid.';
    const named = this.fields.map(({ name, reason }) => (reason ? `${name} (${reason})` : name));
    return `These arguments are not valid: ${named.join(', ')}.`;
  }
}

export function refusingInShape(schema: z.ZodObject): StandardSchemaWithJSON {
  const standard = schema['~standard'];
  const known = Object.keys(schema.shape);
  return {
    '~standard': {
      version: 1,
      vendor: standard.vendor,
      jsonSchema: standard.jsonSchema as StandardSchemaWithJSON['~standard']['jsonSchema'],
      async validate(value) {
        const checked = await standard.validate(value);
        if (!checked.issues) return checked;
        // The top-level names of the schema only: a deeper path can hold a key the caller chose.
        const wrong = new Map<string, string | undefined>();
        for (const issue of checked.issues) {
          const first = issue.path?.[0];
          const name = String(typeof first === 'object' ? first.key : first);
          const { code } = issue as { code?: unknown };
          const reason =
            typeof code === 'string' && FROM_THE_SCHEMA.has(code) ? issue.message : undefined;
          wrong.set(name, wrong.get(name) ?? reason);
        }
        const fields = known.flatMap((name) => {
          if (!wrong.has(name)) return [];
          const reason = wrong.get(name);
          return [reason === undefined ? { name } : { name, reason }];
        });
        return { value: new RefusedArguments(fields) };
      },
    },
  };
}
