import { auditLog, member, serviceToken, workspace } from '@torch/shared/db/schema';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture, withTempDatabase } from '../test/fixtures.ts';
import { createServiceTokenAuth } from '../v1/auth.ts';
import { isWellFormedServiceToken } from '../v1/token-format.ts';
import { parseServiceTokenArgs, runServiceTokenCli } from './service-token.ts';

const databaseUrl = process.env.DATABASE_URL;

// Integration: needs the dev compose Postgres (see db.test.ts). Skipped, loudly, when DATABASE_URL is not set.
if (!databaseUrl) {
  console.warn(
    '[service-token.test] SKIPPED the service token command tests: DATABASE_URL is not set. ' +
      'Start `docker compose -f docker-compose.dev.yml up -d --wait postgres` and set DATABASE_URL (see .env.example).',
  );
}

describe('parseServiceTokenArgs', () => {
  it('parses the four commands', () => {
    expect(
      parseServiceTokenArgs([
        'create-account',
        '--workspace',
        'acme',
        '--name',
        'Billing sync',
        '--teams',
        'ENG,ops',
      ]),
    ).toEqual({
      kind: 'create-account',
      workspace: 'acme',
      name: 'Billing sync',
      teams: ['ENG', 'OPS'],
    });
    expect(
      parseServiceTokenArgs([
        'create-token',
        '--workspace',
        'acme',
        '--account',
        'svc-0123abcd',
        '--name',
        'prod',
      ]),
    ).toEqual({
      kind: 'create-token',
      workspace: 'acme',
      account: 'svc-0123abcd',
      name: 'prod',
      rateLimit: undefined,
    });
    expect(
      parseServiceTokenArgs([
        'create-token',
        '--workspace',
        'acme',
        '--account',
        'svc-0123abcd',
        '--name',
        'prod',
        '--rate-limit',
        '1200',
      ]),
    ).toMatchObject({ kind: 'create-token', rateLimit: 1200 });
    expect(
      parseServiceTokenArgs([
        'revoke',
        '--workspace',
        'acme',
        '--account',
        'svc-0123abcd',
        '--token',
        'trch_AbCdEf',
      ]),
    ).toEqual({ kind: 'revoke', workspace: 'acme', account: 'svc-0123abcd', token: 'trch_AbCdEf' });
    expect(parseServiceTokenArgs(['list', '--workspace', 'acme'])).toEqual({
      kind: 'list',
      workspace: 'acme',
    });
  });

  it.each([
    ['no command', []],
    ['an unknown command', ['delete', '--workspace', 'acme']],
    ['an unknown option', ['list', '--workspace', 'acme', '--force']],
    ['a missing workspace', ['list']],
    ['a missing name', ['create-account', '--workspace', 'acme', '--teams', 'ENG']],
    ['missing teams', ['create-account', '--workspace', 'acme', '--name', 'x']],
    [
      'an empty team list',
      ['create-account', '--workspace', 'acme', '--name', 'x', '--teams', ','],
    ],
    [
      'a team key that is not a key',
      ['create-account', '--workspace', 'acme', '--name', 'x', '--teams', 'eng team'],
    ],
    [
      'more than ten teams',
      ['create-account', '--workspace', 'acme', '--name', 'x', '--teams', 'A,B,C,D,E,F,G,H,I,J,K'],
    ],
    [
      'a repeated team',
      ['create-account', '--workspace', 'acme', '--name', 'x', '--teams', 'ENG,ENG'],
    ],
    [
      'a rate limit of 0',
      ['create-token', '--workspace', 'acme', '--account', 'a', '--name', 'x', '--rate-limit', '0'],
    ],
    [
      'a rate limit of 6001',
      [
        'create-token',
        '--workspace',
        'acme',
        '--account',
        'a',
        '--name',
        'x',
        '--rate-limit',
        '6001',
      ],
    ],
    [
      'a rate limit that is not a number',
      [
        'create-token',
        '--workspace',
        'acme',
        '--account',
        'a',
        '--name',
        'x',
        '--rate-limit',
        'fast',
      ],
    ],
    [
      'a fractional rate limit',
      [
        'create-token',
        '--workspace',
        'acme',
        '--account',
        'a',
        '--name',
        'x',
        '--rate-limit',
        '1.5',
      ],
    ],
    ['a missing token prefix', ['revoke', '--workspace', 'acme', '--account', 'a']],
  ])('rejects %s', (_name, argv) => {
    expect(() => parseServiceTokenArgs(argv)).toThrow();
  });

  it('never repeats a value it refuses: a whole secret given as the token prefix is not echoed back', () => {
    const secret = `trch_${'Z'.repeat(43)}`;

    let message = '';
    try {
      parseServiceTokenArgs([
        'revoke',
        '--workspace',
        'acme',
        '--account',
        'svc-0123abcd',
        '--token',
        secret,
      ]);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).not.toBe('');
    expect(message).not.toContain('ZZZZ');
  });
});

describe.skipIf(!databaseUrl)('the service-token command (Postgres)', () => {
  async function setup(db: Parameters<Parameters<typeof withTempDatabase>[0]>[0]) {
    const f = await createWorkspaceFixture(db.orm);
    const [ws] = await db.orm.select().from(workspace).where(eq(workspace.id, f.workspaceId));
    if (!ws) throw new Error('no workspace');
    const run = (...argv: string[]) => runServiceTokenCli(db.orm, argv);
    return { f, slug: ws.slug, run };
  }

  it('create-account makes the account in the named teams, with no actor in the audit row', async () => {
    await withTempDatabase(async (db) => {
      const { f, slug, run } = await setup(db);

      const out = await run(
        'create-account',
        '--workspace',
        slug,
        '--name',
        'Billing sync',
        '--teams',
        'eng,OPS',
      );

      expect(out.code).toBe(0);
      expect(out.stderr).toBe('');
      const [account] = await db.orm
        .select()
        .from(member)
        .where(and(eq(member.workspaceId, f.workspaceId), eq(member.kind, 'service')));
      expect(account).toMatchObject({ name: 'Billing sync', role: 'guest', kind: 'service' });
      expect(out.stdout.trim().split('\n')).toHaveLength(1);
      expect(out.stdout).toContain(account?.handle);
      const [audit] = await db.orm
        .select()
        .from(auditLog)
        .where(eq(auditLog.workspaceId, f.workspaceId));
      expect(audit).toMatchObject({
        action: 'service_account.created',
        actorMemberId: null,
        targetId: account?.id,
        metadata: { teamCount: 2 },
      });
    });
  });

  it('create-token prints exactly one line that is a well-formed token, and the list afterwards shows the prefix only', async () => {
    await withTempDatabase(async (db) => {
      const { f, slug, run } = await setup(db);
      const made = await run(
        'create-account',
        '--workspace',
        slug,
        '--name',
        'Billing sync',
        '--teams',
        'ENG',
      );
      const handle = /svc-[0-9a-f]{8}/.exec(made.stdout)?.[0] as string;

      const out = await run(
        'create-token',
        '--workspace',
        slug,
        '--account',
        handle,
        '--name',
        'Production',
      );

      expect(out.code).toBe(0);
      const lines = out.stdout.split('\n').filter((line) => line !== '');
      expect(lines).toHaveLength(1);
      const secret = lines[0] as string;
      expect(isWellFormedServiceToken(secret)).toBe(true);
      // Nothing else secret anywhere: the hint for the operator goes to stderr and holds the prefix only.
      expect(out.stderr).not.toContain(secret);
      expect(out.stderr).toContain(secret.slice(0, 11));
      const [stored] = await db.orm
        .select()
        .from(serviceToken)
        .where(eq(serviceToken.workspaceId, f.workspaceId));
      expect(stored).toMatchObject({
        name: 'Production',
        rateLimitPerMinute: 300,
        createdBy: null,
        prefix: secret.slice(0, 11),
      });
      const [audit] = await db.orm
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.workspaceId, f.workspaceId),
            eq(auditLog.action, 'service_token.created'),
          ),
        );
      expect(audit?.actorMemberId).toBeNull();

      const listed = await run('list', '--workspace', slug);
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain(handle);
      expect(listed.stdout).toContain(secret.slice(0, 11));
      expect(listed.stdout).not.toContain(secret);
      expect(listed.stdout).not.toContain(stored?.tokenHash);
      expect(listed.stdout).toContain('Production');
      expect(listed.stdout).toContain('ENG');
      expect(listed.stdout).toContain('never');
      // The token works against the API.
      const auth = createServiceTokenAuth({ orm: db.orm });
      expect(
        await auth.authenticate(
          new Request('http://localhost/api/v1/me', {
            headers: { authorization: `Bearer ${secret}` },
          }),
        ),
      ).not.toBeNull();
    });
  });

  it('create-token takes a rate limit', async () => {
    await withTempDatabase(async (db) => {
      const { f, slug, run } = await setup(db);
      const made = await run(
        'create-account',
        '--workspace',
        slug,
        '--name',
        'x',
        '--teams',
        'ENG',
      );
      const handle = /svc-[0-9a-f]{8}/.exec(made.stdout)?.[0] as string;

      await run(
        'create-token',
        '--workspace',
        slug,
        '--account',
        handle,
        '--name',
        'fast',
        '--rate-limit',
        '1500',
      );

      const [stored] = await db.orm
        .select()
        .from(serviceToken)
        .where(eq(serviceToken.workspaceId, f.workspaceId));
      expect(stored?.rateLimitPerMinute).toBe(1500);
    });
  });

  it('revoke by prefix ends the token; a second revoke keeps the first time', async () => {
    await withTempDatabase(async (db) => {
      const { f, slug, run } = await setup(db);
      const made = await run(
        'create-account',
        '--workspace',
        slug,
        '--name',
        'x',
        '--teams',
        'ENG',
      );
      const handle = /svc-[0-9a-f]{8}/.exec(made.stdout)?.[0] as string;
      const keep = (
        await run('create-token', '--workspace', slug, '--account', handle, '--name', 'keep')
      ).stdout.trim();
      const drop = (
        await run('create-token', '--workspace', slug, '--account', handle, '--name', 'drop')
      ).stdout.trim();
      const auth = createServiceTokenAuth({ orm: db.orm });
      const check = (secret: string) =>
        auth.authenticate(
          new Request('http://localhost/api/v1/me', {
            headers: { authorization: `Bearer ${secret}` },
          }),
        );

      const first = await run(
        'revoke',
        '--workspace',
        slug,
        '--account',
        handle,
        '--token',
        drop.slice(0, 11),
      );
      const [afterFirst] = await db.orm
        .select()
        .from(serviceToken)
        .where(eq(serviceToken.prefix, drop.slice(0, 11)));
      const second = await run(
        'revoke',
        '--workspace',
        slug,
        '--account',
        handle,
        '--token',
        drop.slice(0, 11),
      );
      const [afterSecond] = await db.orm
        .select()
        .from(serviceToken)
        .where(eq(serviceToken.prefix, drop.slice(0, 11)));

      expect([first.code, second.code]).toEqual([0, 0]);
      expect(await check(drop)).toBeNull();
      expect(await check(keep)).not.toBeNull();
      expect(afterFirst?.revokedAt).not.toBeNull();
      expect(afterSecond?.revokedAt?.toISOString()).toBe(afterFirst?.revokedAt?.toISOString());
      const audits = await db.orm
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.workspaceId, f.workspaceId),
            eq(auditLog.action, 'service_token.revoked'),
          ),
        );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actorMemberId).toBeNull();
      const listed = await run('list', '--workspace', slug);
      expect(listed.stdout).toContain('revoked');
    });
  });

  it.each([
    [
      'an unknown workspace',
      (slug: string) => ['list', '--workspace', `${slug}-nope`],
      /workspace/i,
    ],
    [
      'an unknown team key',
      (slug: string) => [
        'create-account',
        '--workspace',
        slug,
        '--name',
        'x',
        '--teams',
        'ENG,NOPE',
      ],
      /NOPE/,
    ],
    [
      'an unknown account',
      (slug: string) => [
        'create-token',
        '--workspace',
        slug,
        '--account',
        'svc-00000000',
        '--name',
        'x',
      ],
      /account/i,
    ],
    [
      'a person as the account',
      (slug: string) => ['create-token', '--workspace', slug, '--account', 'owner', '--name', 'x'],
      /account/i,
    ],
    [
      'an unknown token prefix',
      (slug: string) => [
        'revoke',
        '--workspace',
        slug,
        '--account',
        'svc-00000000',
        '--token',
        'trch_AAAAAA',
      ],
      /account/i,
    ],
  ])('%s exits non-zero with a message and no stack', async (_name, argvOf, message) => {
    await withTempDatabase(async (db) => {
      const { slug, run } = await setup(db);

      const out = await run(...argvOf(slug));

      expect(out.code).not.toBe(0);
      expect(out.stdout).toBe('');
      expect(out.stderr).toMatch(message);
      expect(out.stderr).not.toMatch(/\n\s+at /);
      expect(out.stderr).not.toContain('Error:');
      expect(await db.orm.select().from(serviceToken)).toEqual([]);
    });
  });

  it('an unknown token prefix of a real account is refused, and a deactivated account gets no token', async () => {
    await withTempDatabase(async (db) => {
      const { f, slug, run } = await setup(db);
      const made = await run(
        'create-account',
        '--workspace',
        slug,
        '--name',
        'x',
        '--teams',
        'ENG',
      );
      const handle = /svc-[0-9a-f]{8}/.exec(made.stdout)?.[0] as string;

      const missing = await run(
        'revoke',
        '--workspace',
        slug,
        '--account',
        handle,
        '--token',
        'trch_AAAAAA',
      );
      await db.orm
        .update(member)
        .set({ deactivatedAt: new Date() })
        .where(and(eq(member.workspaceId, f.workspaceId), eq(member.handle, handle)));
      const late = await run(
        'create-token',
        '--workspace',
        slug,
        '--account',
        handle,
        '--name',
        'late',
      );

      expect(missing.code).not.toBe(0);
      expect(missing.stderr).toMatch(/token/i);
      expect(late.code).not.toBe(0);
      expect(late.stdout).toBe('');
      expect(await db.orm.select().from(serviceToken)).toEqual([]);
    });
  });

  it('an unexpected failure prints neither its message nor its stack', async () => {
    const broken = new Proxy({} as never, {
      get() {
        throw new Error('select * from member where token_hash = secret-value-in-message');
      },
    });

    const out = await runServiceTokenCli(broken, ['list', '--workspace', 'acme']);

    expect(out.code).not.toBe(0);
    expect(out.stdout).toBe('');
    expect(out.stderr).not.toContain('secret-value');
    expect(out.stderr).not.toMatch(/\n\s+at /);
    expect(out.stderr.length).toBeGreaterThan(0);
  });
});
