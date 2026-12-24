import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readSecretsConfig, SecretsConfigError } from './config.ts';

const key = (bytes: number) => randomBytes(bytes).toString('base64url');

describe('readSecretsConfig', () => {
  it('unset or empty: key is null and the limits are the defaults', () => {
    const expected = { key: null, maxFileBytes: 524_288_000, maxTotalBytes: 53_687_091_200 };
    expect(readSecretsConfig({})).toEqual(expected);
    expect(
      readSecretsConfig({ SECRETS_KEY: '', IMPORT_MAX_FILE_BYTES: '', IMPORT_MAX_TOTAL_BYTES: '' }),
    ).toEqual(expected);
  });

  it('reads the key (32 bytes or more) and the two limits', () => {
    const raw = key(48);
    const config = readSecretsConfig({
      SECRETS_KEY: raw,
      IMPORT_MAX_FILE_BYTES: '1000',
      IMPORT_MAX_TOTAL_BYTES: '5000',
    });
    expect(Buffer.from(config.key ?? []).toString('base64url')).toBe(raw);
    expect(config.maxFileBytes).toBe(1000);
    expect(config.maxTotalBytes).toBe(5000);
    expect(readSecretsConfig({ SECRETS_KEY: key(32) }).key).toHaveLength(32);
  });

  it('a 31-byte SECRETS_KEY stops the server, and the message holds no value', () => {
    const short = key(31);
    let message = '';
    let error: unknown;
    try {
      readSecretsConfig({ SECRETS_KEY: short });
    } catch (caught) {
      error = caught;
      message = (caught as Error).message;
    }
    expect(error).toBeInstanceOf(SecretsConfigError);
    expect(message).toMatch(/SECRETS_KEY/);
    expect(message).not.toContain(short);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(short);
  });

  it('a key that is not base64url is refused without echoing it', () => {
    for (const bad of [`${key(40)}+/==`, `${key(40)} `, `${key(40)}\n`, 'é'.repeat(50)]) {
      let message = '';
      try {
        readSecretsConfig({ SECRETS_KEY: bad });
      } catch (caught) {
        expect(caught).toBeInstanceOf(SecretsConfigError);
        message = (caught as Error).message;
      }
      expect(message).toMatch(/SECRETS_KEY/);
      expect(message).not.toContain(bad.trim());
    }
  });

  it('refuses a limit that is not a whole number of at least 1, naming the variable only', () => {
    for (const bad of ['0', '-5', '1.5', '1e3', 'abc', '99999999999999999999', ' 12']) {
      for (const name of ['IMPORT_MAX_FILE_BYTES', 'IMPORT_MAX_TOTAL_BYTES']) {
        let message = '';
        try {
          readSecretsConfig({ [name]: bad });
        } catch (caught) {
          expect(caught).toBeInstanceOf(SecretsConfigError);
          message = (caught as Error).message;
        }
        expect(message, `${name}=${bad}`).toContain(name);
        expect(message).not.toContain(bad);
      }
    }
  });

  it('the file limit must not be larger than the total, also against the default', () => {
    expect(() =>
      readSecretsConfig({ IMPORT_MAX_FILE_BYTES: '2000', IMPORT_MAX_TOTAL_BYTES: '1000' }),
    ).toThrow(/IMPORT_MAX_FILE_BYTES/);
    // Only the total is set, below the default file limit.
    expect(() => readSecretsConfig({ IMPORT_MAX_TOTAL_BYTES: '1000' })).toThrow(
      /IMPORT_MAX_FILE_BYTES/,
    );
    expect(
      readSecretsConfig({ IMPORT_MAX_FILE_BYTES: '1000', IMPORT_MAX_TOTAL_BYTES: '1000' }),
    ).toMatchObject({ maxFileBytes: 1000, maxTotalBytes: 1000 });
  });
});
