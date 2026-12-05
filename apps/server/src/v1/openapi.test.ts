// The OpenAPI document of /api/v1 is built from the registry (openapi.ts) and committed (docs/api/openapi.json). These
// tests keep the committed file equal to the generated one, the document valid, and the document and the routes in
// agreement: what the document says a body looks like is what the route accepts. No database.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Validator } from '@seriousme/openapi-schema-validator';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  API_VERSION,
  buildOpenApi,
  OPENAPI_DOCUMENT_VERSION,
  type OpenApiDocument,
} from './openapi.ts';
import { V1_ERROR_STATUS } from './operation.ts';
import { V1_OPERATIONS } from './registry.ts';

const committedPath = fileURLToPath(new URL('../../../../docs/api/openapi.json', import.meta.url));
const generated = buildOpenApi(V1_OPERATIONS);

type Operations = Record<string, Record<string, unknown>>;
const operationsOf = (document: OpenApiDocument): Operations =>
  document.paths as unknown as Operations;

describe('docs/api/openapi.json', () => {
  it('equals buildOpenApi(V1_OPERATIONS)', () => {
    const committed = JSON.parse(readFileSync(committedPath, 'utf8')) as unknown;
    expect(
      committed,
      'docs/api/openapi.json is out of date: run `pnpm openapi:build` and commit the file',
    ).toEqual(JSON.parse(JSON.stringify(generated)));
  });

  it('is the generated text, byte for byte (two-space JSON and a final newline)', () => {
    expect(readFileSync(committedPath, 'utf8')).toBe(`${JSON.stringify(generated, null, 2)}\n`);
  });
});

describe('the document', () => {
  it('validates as OpenAPI 3.1', async () => {
    const validator = new Validator();
    const result = await validator.validate(JSON.parse(JSON.stringify(generated)));
    expect(result.valid, JSON.stringify(result.errors, null, 2)).toBe(true);
    expect(validator.version).toBe('3.1');
  });

  it('names the API version, serves /api/v1 and asks for a bearer token', () => {
    expect(API_VERSION).toBe('v1');
    expect(generated.openapi).toBe('3.1.0');
    expect(generated.info.version).toBe(OPENAPI_DOCUMENT_VERSION);
    expect(generated.info.version).toBe('1.0.0');
    expect(generated.servers).toEqual([{ url: '/api/v1' }]);
    expect(generated.components.securitySchemes).toEqual({
      bearerAuth: { type: 'http', scheme: 'bearer' },
    });
    expect(generated.security).toEqual([{ bearerAuth: [] }]);
  });

  it('has one path item per path and one operation per registry entry, with its id', () => {
    const found: string[] = [];
    for (const [path, item] of Object.entries(operationsOf(generated))) {
      for (const [method, operation] of Object.entries(item)) {
        found.push(`${method} ${path} ${(operation as { operationId: string }).operationId}`);
      }
    }
    expect(found.sort()).toEqual(
      V1_OPERATIONS.map((op) => `${op.method} ${op.path} ${op.id}`).sort(),
    );
  });

  it('every operation lists 401, 429 and 500 with the Error schema', () => {
    for (const op of V1_OPERATIONS) {
      const item = operationsOf(generated)[op.path]?.[op.method] as {
        responses: Record<string, { content?: Record<string, { schema: { $ref: string } }> }>;
      };
      for (const status of ['401', '429', '500']) {
        const response = item.responses[status];
        expect(response, `${op.id} ${status}`).toBeDefined();
        expect(response?.content?.['application/json']?.schema.$ref, `${op.id} ${status}`).toBe(
          '#/components/schemas/Error',
        );
      }
      const retry = (item.responses['429'] as { headers?: Record<string, unknown> }).headers;
      expect(Object.keys(retry ?? {}), op.id).toContain('Retry-After');
    }
  });

  it('every error code of an operation appears under the status the server answers it with', () => {
    for (const op of V1_OPERATIONS) {
      const item = operationsOf(generated)[op.path]?.[op.method] as {
        responses: Record<string, { description: string }>;
      };
      for (const code of op.errors) {
        const status = String(V1_ERROR_STATUS[code]);
        expect(item.responses[status]?.description, `${op.id} ${code}`).toContain(code);
      }
    }
  });

  it('the Error schema is { error, message, details? } and lists the codes', () => {
    const error = (generated.components.schemas as Record<string, Record<string, unknown>>)
      .Error as {
      required: string[];
      additionalProperties: boolean;
      properties: { error: { enum: string[] } };
    };
    expect(error.required).toEqual(['error', 'message']);
    expect(Object.keys(error.properties).sort()).toEqual(['details', 'error', 'message']);
    expect(error.additionalProperties).toBe(false);
    const codes = [...error.properties.error.enum];
    expect(codes).toContain('unauthenticated');
    expect(codes).toContain('rate_limited');
    expect(codes).toContain('internal');
    for (const op of V1_OPERATIONS) for (const code of op.errors) expect(codes).toContain(code);
  });

  it('no schema and no parameter of the answers carries an email: only GET /members takes one, and answers none', () => {
    const text = JSON.stringify(generated);
    // The one place the word appears: the query parameter of the lookup, and the words that describe it.
    const members = operationsOf(generated)['/members']?.get as {
      parameters: { name: string }[];
      responses: Record<string, { content?: { 'application/json': { schema: unknown } } }>;
    };
    expect(members.parameters.map((p) => p.name)).toEqual(['email']);
    const answer = resolveRefs(
      members.responses['200']?.content?.['application/json'].schema,
      generated,
    );
    expect(JSON.stringify(answer)).not.toMatch(/"email"/);
    const schemas = generated.components.schemas as Record<string, { properties?: object }>;
    for (const [name, schema] of Object.entries(schemas)) {
      expect(Object.keys(schema.properties ?? {}), name).not.toContain('email');
    }
    // No operation other than the lookup has an email parameter.
    expect([...text.matchAll(/"name":"email"/g)]).toHaveLength(1);
  });

  it('a write takes the Idempotency-Key header and says it may answer a replay', () => {
    for (const op of V1_OPERATIONS) {
      const item = operationsOf(generated)[op.path]?.[op.method] as {
        parameters?: { name: string; in: string; required?: boolean }[];
        responses: Record<string, { headers?: Record<string, unknown> }>;
      };
      const key = item.parameters?.find((p) => p.name === 'Idempotency-Key');
      if (op.request?.idempotent) {
        expect(key, op.id).toMatchObject({ in: 'header', required: true });
        expect(Object.keys(item.responses[String(op.success.status)]?.headers ?? {})).toContain(
          'Idempotent-Replayed',
        );
      } else {
        expect(key, op.id).toBeUndefined();
      }
    }
  });
});

// One sample the route accepts and one it refuses, per body. A body schema without a row here fails: the person who
// adds an operation says what its body looks like to the document and to the route.
const TEAM = '3f2b1c9e-0d4a-4b7e-9c61-5a8d2e7f1b04';
const BODY_SAMPLES: Record<string, { accepted: unknown[]; refused: unknown[] }> = {
  createIssue: {
    accepted: [
      { teamId: TEAM, title: 'A title' },
      {
        teamId: TEAM,
        title: 'Everything',
        description: 'Text',
        priority: 2,
        estimate: null,
        labelIds: [TEAM],
        links: [{ url: 'https://example.test/a' }],
        externalRef: { source: 'crm', id: '42' },
      },
    ],
    refused: [
      {},
      { teamId: TEAM },
      { teamId: 'not-a-uuid', title: 'x' },
      { teamId: TEAM, title: 'x', creatorId: TEAM },
      { teamId: TEAM, title: 'x', priority: 9 },
      { teamId: TEAM, title: 'x', externalRef: { source: 'Upper Case', id: '1' } },
    ],
  },
  updateIssue: {
    accepted: [{ title: 'New' }, { assigneeId: null, addLabelIds: [TEAM] }, { priority: 0 }],
    refused: [{ priority: 5 }, { teamId: TEAM }, { addLabelIds: ['x'] }, { title: 3 }],
  },
};

describe('the request bodies of the document are the ones the routes parse', () => {
  it('every row of the sample table names an operation that has a body', () => {
    const withBody = V1_OPERATIONS.filter((op) => op.request?.body).map((op) => op.id);
    expect(Object.keys(BODY_SAMPLES).sort()).toEqual(withBody.sort());
  });

  for (const op of V1_OPERATIONS) {
    if (!op.request?.body) continue;
    it(`${op.id}: the document schema and the route schema agree on every sample`, () => {
      const samples = BODY_SAMPLES[op.id];
      expect(samples, `add body samples for ${op.id}`).toBeDefined();
      const item = operationsOf(generated)[op.path]?.[op.method] as {
        requestBody: { content: { 'application/json': { schema: Record<string, unknown> } } };
      };
      const documented = z.fromJSONSchema(
        resolveRefs(item.requestBody.content['application/json'].schema, generated),
      );
      for (const sample of samples?.accepted ?? []) {
        expect(
          op.request?.body?.safeParse(sample).success,
          `route: ${JSON.stringify(sample)}`,
        ).toBe(true);
        expect(documented.safeParse(sample).success, `document: ${JSON.stringify(sample)}`).toBe(
          true,
        );
      }
      for (const sample of samples?.refused ?? []) {
        expect(
          op.request?.body?.safeParse(sample).success,
          `route: ${JSON.stringify(sample)}`,
        ).toBe(false);
        expect(documented.safeParse(sample).success, `document: ${JSON.stringify(sample)}`).toBe(
          false,
        );
      }
    });
  }
});

/** Inlines `#/components/schemas/...` references, so the schema can be rebuilt on its own. */
function resolveRefs(schema: unknown, document: OpenApiDocument): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const ref = (value as { $ref?: unknown }).$ref;
      if (typeof ref === 'string') {
        const name = ref.replace('#/components/schemas/', '');
        return walk((document.components.schemas as Record<string, unknown>)[name]);
      }
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry)]));
    }
    return value;
  };
  return walk(schema) as Record<string, unknown>;
}
