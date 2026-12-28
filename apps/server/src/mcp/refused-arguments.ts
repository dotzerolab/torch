// Arguments that do not fit a tool's schema. Left to itself the library answers them with its own plain text, unlike
// every other refusal. It takes any Standard Schema, so it is given the tool's own schema with one difference: a value
// that does not fit passes through as a `RefusedArguments`, and the tool wrapper answers it in the usual shape. The
// JSON schema a client reads is the same, and only the names of the fields are kept, never what was sent.
import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { z } from 'zod';

export class RefusedArguments {
  readonly fields: readonly string[];
  constructor(fields: readonly string[]) {
    this.fields = fields;
  }

  get message(): string {
    return this.fields.length > 0
      ? `These arguments are not valid: ${this.fields.join(', ')}.`
      : 'The arguments are not valid.';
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
        const wrong = new Set(
          checked.issues.map((issue) => {
            const first = issue.path?.[0];
            return String(typeof first === 'object' ? first.key : first);
          }),
        );
        return { value: new RefusedArguments(known.filter((name) => wrong.has(name))) };
      },
    },
  };
}
