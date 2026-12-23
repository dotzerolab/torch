import { describe, expect, it } from 'vitest';
import {
  allowedScopes,
  effectiveScopes,
  MCP_SCOPES,
  OFFERED_SCOPES,
  parseScopeString,
} from './mcp-scopes.ts';
import type { Role } from './permissions.ts';

const ROLES: Role[] = ['owner', 'admin', 'member', 'guest'];

describe('allowedScopes', () => {
  it('a guest can never get admin', () => {
    expect(allowedScopes('guest')).not.toContain('admin');
    expect(allowedScopes('member')).not.toContain('admin');
  });

  it('admin is not offered in v1, whatever the role', () => {
    for (const role of ROLES) expect(allowedScopes(role)).not.toContain('admin');
    expect(OFFERED_SCOPES).toEqual(['read', 'write', 'handoffs']);
  });

  it('every role gets read, write and handoffs, in the order of MCP_SCOPES', () => {
    for (const role of ROLES) expect(allowedScopes(role)).toEqual(['read', 'write', 'handoffs']);
  });

  it('the list of scopes is the four known words', () => {
    expect([...MCP_SCOPES]).toEqual(['read', 'write', 'handoffs', 'admin']);
  });
});

describe('effectiveScopes', () => {
  it('a demoted admin keeps read write handoffs and loses admin', () => {
    expect(effectiveScopes(['read', 'admin'], 'member')).toEqual(['read']);
    expect(effectiveScopes(['read', 'write', 'handoffs', 'admin'], 'member')).toEqual([
      'read',
      'write',
      'handoffs',
    ]);
  });

  it('what was granted is never widened by the role', () => {
    expect(effectiveScopes(['read'], 'owner')).toEqual(['read']);
    expect(effectiveScopes([], 'owner')).toEqual([]);
  });

  it('the answer follows the order of MCP_SCOPES and has no duplicates', () => {
    expect(effectiveScopes(['handoffs', 'read', 'read'], 'admin')).toEqual(['read', 'handoffs']);
  });
});

describe('parseScopeString', () => {
  it('merges duplicates and extra spaces', () => {
    expect(parseScopeString('read  read write')).toEqual(['read', 'write']);
  });

  it('an unknown word makes the whole string invalid', () => {
    expect(parseScopeString('read delete')).toBeNull();
    expect(parseScopeString('Read')).toBeNull();
  });

  it('a scope that is known but not offered is refused, unless it is offered', () => {
    expect(parseScopeString('read admin')).toBeNull();
    expect(parseScopeString('read admin', MCP_SCOPES)).toEqual(['read', 'admin']);
  });

  it('an absent value means the offered scopes', () => {
    const all = parseScopeString(undefined);
    expect(all).toEqual(['read', 'write', 'handoffs']);
    // A copy: callers may mutate it.
    expect(all).not.toBe(OFFERED_SCOPES);
  });

  it('an empty or blank string is invalid, not "everything"', () => {
    expect(parseScopeString('')).toBeNull();
    expect(parseScopeString('   ')).toBeNull();
  });

  it('only a space separates words', () => {
    expect(parseScopeString('read,write')).toBeNull();
    expect(parseScopeString('read\twrite')).toBeNull();
  });
});
