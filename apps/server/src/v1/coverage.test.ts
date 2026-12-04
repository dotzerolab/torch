// A route under /api/v1 that is not in the endpoint table has no answer to "who may call this, and what does each kind
// of caller get?". This fails the day someone adds one, and the day a row outlives its route.
import { describe, expect, it } from 'vitest';
import { listRoutes } from '../app.ts';
import { createRouteProbeApp } from '../test/endpoints.ts';
import { V1_CALLER_KINDS, V1_ENDPOINTS, v1PatternOf } from './endpoints.ts';

const registered = listRoutes(createRouteProbeApp())
  .filter((route) => route.path.startsWith('/api/v1/'))
  .map((route) => `${route.method} ${route.path}`);
const covered = V1_ENDPOINTS.map(v1PatternOf);

describe('every /api/v1 route has a row in V1_ENDPOINTS', () => {
  it('no registered route is missing a row', () => {
    expect(registered.filter((pattern) => !covered.includes(pattern))).toEqual([]);
  });

  it('no row is without a route', () => {
    expect(covered.filter((pattern) => !registered.includes(pattern))).toEqual([]);
  });

  it('finds the routes it is meant to guard', () => {
    expect(registered).toContain('GET /api/v1/me');
  });

  it('row names are unique and every row says what all eight kinds of caller get', () => {
    const names = V1_ENDPOINTS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of V1_ENDPOINTS) {
      expect(Object.keys(c.expect).sort(), c.name).toEqual([...V1_CALLER_KINDS].sort());
    }
  });
});
