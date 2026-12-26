import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const mainPath = join(dirname(fileURLToPath(import.meta.url)), 'main.ts');

describe('server startup', () => {
  it('starts the handoff release job with the database and stops it on shutdown', () => {
    const source = readFileSync(mainPath, 'utf8');
    expect(source).toMatch(/startHandoffRelease\(db\.orm\)/);
    expect(source).toMatch(/function shutdown\(\)[\s\S]*stopHandoffRelease\?\.\(\)/);
  });

  it('starts the cycle schedule next to the email dispatcher, with the database, and stops it on shutdown', () => {
    const source = readFileSync(mainPath, 'utf8');
    expect(source).toMatch(/startCycleSchedule\(db\.orm\)/);
    expect(source.indexOf('startCycleSchedule(db.orm)')).toBeGreaterThan(
      source.indexOf('startEmailDispatcher('),
    );
    expect(source).toMatch(/function shutdown\(\)[\s\S]*stopCycles\?\.\(\)/);
    expect(source.match(/startCycleSchedule\(/g)).toHaveLength(1);
  });

  it('runs imports in this process, with the access bus the app uses, only with a database and a secrets key, and stops them on shutdown', () => {
    const source = readFileSync(mainPath, 'utf8');
    expect(source).toMatch(/startImportRunner\(/);
    expect(source).toMatch(/db && secrets\.key/);
    expect(source).toMatch(/const accessBus = createAccessBus\(\)/);
    expect(source).toMatch(/createApp\(\{[\s\S]*?\baccessBus\b[\s\S]*?\}\)/);
    expect(source).toMatch(/startImportRunner\(\{[\s\S]*?\baccessBus\b[\s\S]*?\}\)/);
    expect(source).toMatch(/function shutdown\(\)[\s\S]*stopImports\?\.\(\)/);
    expect(source.match(/startImportRunner\(/g)).toHaveLength(1);
  });

  it('says once at startup that certificate checks are off, when the import is on', () => {
    const source = readFileSync(mainPath, 'utf8');
    expect(source).toMatch(/secrets\.key && tlsChecksOff\(process\.env\)/);
    expect(source).toContain('NODE_EXTRA_CA_CERTS');
  });

  it('stops with the file path and field name when the brand file is missing a field', () => {
    const dir = mkdtempSync(join(tmpdir(), 'main-test-'));
    try {
      const brandPath = join(dir, 'brand.json');
      writeFileSync(brandPath, JSON.stringify({ logoLight: '/x.svg' }));

      const result = spawnSync(process.execPath, [mainPath], {
        env: { ...process.env, PORT: '43901', BRAND_CONFIG_PATH: brandPath },
        encoding: 'utf8',
        timeout: 15_000,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(brandPath);
      expect(result.stderr).toContain('productName');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops with a clear message when APP_URL is not an http(s) URL while a database is configured', () => {
    const result = spawnSync(process.execPath, [mainPath], {
      env: {
        ...process.env,
        PORT: '43902',
        BRAND_CONFIG_PATH: '',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x',
        APP_URL: 'not a url',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('APP_URL');
  });

  it('stops with a clear message when TRUST_PROXY is neither true nor false', () => {
    const result = spawnSync(process.execPath, [mainPath], {
      env: {
        ...process.env,
        PORT: '43903',
        BRAND_CONFIG_PATH: '',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x',
        APP_URL: 'http://localhost:5173',
        TRUST_PROXY: 'maybe',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('TRUST_PROXY');
  });

  it('stops with a clear message that names the missing variable when S3_ENDPOINT is set without a bucket', () => {
    const result = spawnSync(process.execPath, [mainPath], {
      env: {
        ...process.env,
        PORT: '43904',
        BRAND_CONFIG_PATH: '',
        DATABASE_URL: '',
        S3_ENDPOINT: 'http://127.0.0.1:1',
        S3_BUCKET: '',
        S3_ACCESS_KEY_ID: 'id-for-the-test',
        S3_SECRET_ACCESS_KEY: 'secret-for-the-test',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('S3_BUCKET');
    expect(result.stderr).not.toContain('secret-for-the-test');
  });

  // One case per variable, each with its own time: a case starts a server process (up to the 15 s of its `spawnSync`),
  // and three in one case ran past the default 5 s on a busy runner.
  const tooShort = 'c2hvcnQtc2lnbmluZy1rZXk';
  it.each([
    ['OAUTH_SIGNING_KEY', tooShort],
    ['MCP_ENABLED', 'maybe'],
    ['MCP_ALLOWED_ORIGINS', 'https://app.example.test/path'],
    ['SECRETS_KEY', tooShort],
    ['IMPORT_MAX_FILE_BYTES', 'plenty'],
    ['IMPORT_MAX_TOTAL_BYTES', '0'],
  ] as const)(
    'stops with a message that names %s, never the value, when it is wrong',
    (name, value) => {
      const result = spawnSync(process.execPath, [mainPath], {
        env: {
          ...process.env,
          PORT: '43905',
          BRAND_CONFIG_PATH: '',
          DATABASE_URL: '',
          [name]: value,
        },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(result.status, name).not.toBe(0);
      expect(result.stderr, name).toContain(name);
      expect(result.stderr, name).not.toContain(tooShort);
      expect(result.stderr, name).not.toContain(`${name}=`);
      expect(result.stderr, name).not.toContain(` ${value}`);
    },
    25_000,
  );
});
