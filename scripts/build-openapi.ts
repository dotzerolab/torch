// `pnpm openapi:build`: writes docs/api/openapi.json, the OpenAPI document of /api/v1, from the route registry
// (apps/server/src/v1/registry.ts). `pnpm openapi:check` fails when the committed file is not what this would write,
// and when the document is not valid OpenAPI 3.1 (apps/server/src/v1/openapi.test.ts).
// Usage: node scripts/build-openapi.ts [--out <file>]   (default: docs/api/openapi.json)
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildOpenApi } from '../apps/server/src/v1/openapi.ts';
import { V1_OPERATIONS } from '../apps/server/src/v1/registry.ts';

const argument = process.argv.indexOf('--out');
const out =
  argument === -1
    ? fileURLToPath(new URL('../docs/api/openapi.json', import.meta.url))
    : (process.argv[argument + 1] ?? '');
if (!out) throw new Error('--out needs a file');

writeFileSync(out, `${JSON.stringify(buildOpenApi(V1_OPERATIONS), null, 2)}\n`);
console.log(`wrote ${out}`);
