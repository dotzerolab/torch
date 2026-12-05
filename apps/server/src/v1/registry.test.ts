// The registry is the one source of the routes and of the OpenAPI document (see registry.ts). This file keeps the two
// in step with the app that is really mounted: an operation without a route, or a route without an operation, fails.
import { describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import { createRouteProbeApp } from '../test/endpoints.ts';
import { V1_ERROR_STATUS } from './operation.ts';
import { honoPath, V1_OPERATIONS } from './registry.ts';

const registered = listRoutes(createRouteProbeApp())
  .filter((route) => route.path.startsWith('/api/v1/'))
  .map((route) => `${route.method} ${route.path}`)
  .sort();
const declared = V1_OPERATIONS.map(
  (op) => `${op.method.toUpperCase()} /api/v1${honoPath(op.path)}`,
).sort();

describe('the route registry', () => {
  it('every operation of the registry is a registered route and every /api/v1 route is in the registry', () => {
    expect(registered).toEqual(declared);
    expect(registered.length).toBeGreaterThan(0);
  });

  it('GET /me is an operation like the others', () => {
    expect(declared).toContain('GET /api/v1/me');
  });

  it('operation ids and method-path pairs are unique', () => {
    const ids = V1_OPERATIONS.map((op) => op.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(declared).size).toBe(declared.length);
    for (const id of ids) expect(id, id).toMatch(/^[a-z][A-Za-z0-9]*$/);
  });

  it('every operation says what it does, and a write takes the Idempotency-Key', () => {
    for (const op of V1_OPERATIONS) {
      expect(op.summary.length, op.id).toBeGreaterThan(8);
      if (op.method !== 'get') expect(op.request?.idempotent, op.id).toBe(true);
    }
  });

  it('every error code an operation lists has a status of its own', () => {
    for (const op of V1_OPERATIONS) {
      for (const code of op.errors)
        expect(V1_ERROR_STATUS[code], `${op.id}: ${code}`).toBeTypeOf('number');
      expect(new Set(op.errors).size, op.id).toBe(op.errors.length);
    }
  });

  it('every path parameter of a path is used by that path once', () => {
    for (const op of V1_OPERATIONS) {
      const names = [...op.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      expect(new Set(names).size, op.path).toBe(names.length);
    }
  });
});
