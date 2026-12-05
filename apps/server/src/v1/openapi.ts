// The OpenAPI 3.1 document of /api/v1, built from the registry (registry.ts). The document is a function of the
// operations: their paths, their input schemas, their answers and the refusals they list. `docs/api/openapi.json` is
// this document written to disk (`pnpm openapi:build`); `openapi.test.ts` fails when the file is out of date.
import { z } from 'zod';
import { impliedErrors, type Operation, V1_ERROR_STATUS, type V1ErrorCode } from './operation.ts';

/** The version in the path: `/api/v1`. Breaking changes are a new version, never a change inside this one. */
export const API_VERSION = 'v1';
/** The version of this document: additive changes inside v1 raise the minor number. */
export const OPENAPI_DOCUMENT_VERSION = '1.0.0';

export type OpenApiDocument = {
  openapi: '3.1.0';
  info: { title: string; version: string; description: string };
  servers: { url: string }[];
  security: Record<string, string[]>[];
  paths: Record<string, Record<string, unknown>>;
  components: { securitySchemes: Record<string, unknown>; schemas: Record<string, unknown> };
};

type JsonSchema = Record<string, unknown>;

const REF_PREFIX = '#/components/schemas/';

/** A zod schema as a JSON Schema, its named parts moved to `components.schemas` (collected in `defs`). */
function toSchema(
  schema: z.ZodType,
  io: 'input' | 'output',
  defs: Map<string, JsonSchema>,
): JsonSchema {
  const {
    $schema: _dialect,
    $defs,
    ...rest
  } = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io,
  }) as JsonSchema & { $defs?: Record<string, JsonSchema> };
  for (const [id, definition] of Object.entries($defs ?? {})) {
    const text = JSON.stringify(definition);
    const known = defs.get(id);
    if (known && JSON.stringify(known) !== rewrite(text)) {
      throw new Error(`two different schemas share the id "${id}"`);
    }
    defs.set(id, JSON.parse(rewrite(text)) as JsonSchema);
  }
  return JSON.parse(rewrite(JSON.stringify(rest))) as JsonSchema;
}

const rewrite = (text: string): string => text.replaceAll('#/$defs/', REF_PREFIX);

const ref = (name: string): JsonSchema => ({ $ref: `${REF_PREFIX}${name}` });

function parametersOf(op: Operation, defs: Map<string, JsonSchema>): JsonSchema[] {
  const parameters: JsonSchema[] = [];
  for (const [, name] of op.path.matchAll(/\{(\w+)\}/g)) {
    parameters.push({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
      ...(name && op.params?.[name] ? { description: op.params[name] } : {}),
    });
  }
  if (op.request?.query) {
    const query = toSchema(op.request.query, 'input', defs) as {
      properties?: Record<string, JsonSchema>;
      required?: string[];
    };
    for (const [name, schema] of Object.entries(query.properties ?? {})) {
      const { description, ...rest } = schema as { description?: string };
      parameters.push({
        name,
        in: 'query',
        required: query.required?.includes(name) ?? false,
        ...(description ? { description } : {}),
        schema: rest,
      });
    }
  }
  if (op.request?.idempotent) {
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      description:
        'A value of 1 to 128 visible characters, new for each change. Sending the same key and body again answers the first answer and changes nothing (kept 24 hours).',
      schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[\\x21-\\x7e]+$' },
    });
  }
  return parameters;
}

/** Every refusal of the operation grouped by its status, the codes that can cause it in the description. */
function errorResponses(op: Operation): Record<string, JsonSchema> {
  const byStatus = new Map<number, V1ErrorCode[]>();
  const add = (status: number, code: V1ErrorCode) => {
    const codes = byStatus.get(status) ?? [];
    if (!codes.includes(code)) codes.push(code);
    byStatus.set(status, codes);
  };
  for (const code of [...impliedErrors(op), ...op.errors]) add(V1_ERROR_STATUS[code], code);
  if (op.request?.body) add(413, 'invalid_input');

  const responses: Record<string, JsonSchema> = {};
  for (const [status, codes] of [...byStatus].sort(([a], [b]) => a - b)) {
    const headers =
      status === 429
        ? {
            'Retry-After': {
              description: 'Whole seconds until the limit allows another request.',
              schema: { type: 'integer', minimum: 1 },
            },
          }
        : status === 401
          ? {
              'WWW-Authenticate': {
                description: 'Always `Bearer`.',
                schema: { type: 'string', const: 'Bearer' },
              },
            }
          : undefined;
    responses[String(status)] = {
      description: `Refused: ${codes.map((code) => `\`${code}\``).join(', ')}.`,
      ...(headers ? { headers } : {}),
      content: { 'application/json': { schema: ref('Error') } },
    };
  }
  responses['500'] = {
    description:
      'Refused: `internal`. Something went wrong on the server; the request may be retried.',
    content: { 'application/json': { schema: ref('Error') } },
  };
  return responses;
}

function operationOf(op: Operation, defs: Map<string, JsonSchema>): JsonSchema {
  const parameters = parametersOf(op, defs);
  const success: JsonSchema = {
    description: op.success.status === 201 ? 'Created.' : 'Success.',
    ...(op.request?.idempotent
      ? {
          headers: {
            'Idempotent-Replayed': {
              description:
                'Present, with the value `true`, when this is the stored answer of an earlier request with the same Idempotency-Key.',
              schema: { type: 'string', const: 'true' },
            },
          },
        }
      : {}),
    content: { 'application/json': { schema: toSchema(op.success.body, 'output', defs) } },
  };
  return {
    operationId: op.id,
    summary: op.summary,
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(op.request?.body
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: toSchema(op.request.body, 'input', defs) } },
          },
        }
      : {}),
    responses: { [String(op.success.status)]: success, ...errorResponses(op) },
  };
}

export function buildOpenApi(operations: readonly Operation[]): OpenApiDocument {
  const defs = new Map<string, JsonSchema>();
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of operations) {
    paths[op.path] = { ...paths[op.path], [op.method]: operationOf(op, defs) };
  }

  const codes = [
    ...new Set(['internal', ...operations.flatMap((op) => [...impliedErrors(op), ...op.errors])]),
  ].sort();
  defs.set('Error', {
    type: 'object',
    description:
      'Every refusal, whatever produced it: a stable code, a message for developers, optional details.',
    properties: {
      error: { type: 'string', enum: codes },
      message: { type: 'string' },
      details: { type: 'object', additionalProperties: true },
    },
    required: ['error', 'message'],
    additionalProperties: false,
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'Integrator API',
      version: OPENAPI_DOCUMENT_VERSION,
      description:
        'Create, read, search and update issues, read teams, workflow states, labels and members, and follow the event feed. Authenticate with `Authorization: Bearer <token>`. Every write needs an `Idempotency-Key` header.',
    },
    servers: [{ url: `/api/${API_VERSION}` }],
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: Object.fromEntries([...defs].sort(([a], [b]) => a.localeCompare(b))),
    },
  };
}
