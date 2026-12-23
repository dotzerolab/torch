import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { McpConfigError, readMcpConfig } from './config.ts';

const key = (bytes: number) => randomBytes(bytes).toString('base64url');

describe('readMcpConfig', () => {
  it('defaults: enabled, no signing key, no allowed origins', () => {
    expect(readMcpConfig({})).toEqual({ enabled: true, signingKey: null, allowedOrigins: [] });
    expect(
      readMcpConfig({ MCP_ENABLED: '', OAUTH_SIGNING_KEY: '', MCP_ALLOWED_ORIGINS: '' }),
    ).toEqual({
      enabled: true,
      signingKey: null,
      allowedOrigins: [],
    });
  });

  it('reads the switch, the key and the origins', () => {
    const raw = key(48);
    const config = readMcpConfig({
      MCP_ENABLED: 'false',
      OAUTH_SIGNING_KEY: raw,
      MCP_ALLOWED_ORIGINS:
        'https://a.example.test, http://localhost:5173 ,https://b.example.test:8443',
    });
    expect(config.enabled).toBe(false);
    expect(Buffer.from(config.signingKey ?? []).toString('base64url')).toBe(raw);
    expect(config.allowedOrigins).toEqual([
      'https://a.example.test',
      'http://localhost:5173',
      'https://b.example.test:8443',
    ]);
  });

  it('a key shorter than 32 bytes is refused and the error names the variable, not the value', () => {
    const short = key(31);
    let message = '';
    try {
      readMcpConfig({ OAUTH_SIGNING_KEY: short });
    } catch (error) {
      expect(error).toBeInstanceOf(McpConfigError);
      message = (error as Error).message;
    }
    expect(message).toMatch(/OAUTH_SIGNING_KEY/);
    expect(message).not.toContain(short);
    expect(() => readMcpConfig({ OAUTH_SIGNING_KEY: key(32) })).not.toThrow();
  });

  it('a key that is not base64url is refused without echoing it', () => {
    const bad = `${key(40)}+/==`;
    let message = '';
    try {
      readMcpConfig({ OAUTH_SIGNING_KEY: bad });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/OAUTH_SIGNING_KEY/);
    expect(message).not.toContain(bad);
  });

  it('MCP_ENABLED=maybe is refused', () => {
    expect(() => readMcpConfig({ MCP_ENABLED: 'maybe' })).toThrow(McpConfigError);
    expect(() => readMcpConfig({ MCP_ENABLED: 'maybe' })).toThrow(/MCP_ENABLED/);
    expect(readMcpConfig({ MCP_ENABLED: 'true' }).enabled).toBe(true);
  });

  it('an origin with a path is refused', () => {
    for (const origin of [
      'https://a.example.test/app',
      'https://a.example.test/',
      'a.example.test',
      'ftp://a.example.test',
      'https://u:p@a.example.test',
      'https://a.example.test?x=1',
    ]) {
      expect(() => readMcpConfig({ MCP_ALLOWED_ORIGINS: origin }), origin).toThrow(
        /MCP_ALLOWED_ORIGINS/,
      );
    }
  });
});
