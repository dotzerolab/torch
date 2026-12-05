// Service accounts and their tokens from the shell of the instance: the way to make the first token, and the way to
// rotate one without a settings screen (that arrives with personal tokens). Shell access to the instance is the
// authority, as for `bootstrap`: nothing here has an acting member (`actorMemberId` and `created_by` are null in the
// audit log and on the token).
//
//   pnpm --silent --filter @torch/server service-token create-account --workspace <slug> --name <text> --teams ENG,OPS
//   pnpm --silent --filter @torch/server service-token create-token --workspace <slug> --account <handle> --name <text> [--rate-limit <n>]
//   pnpm --silent --filter @torch/server service-token revoke --workspace <slug> --account <handle> --token <prefix>
//   pnpm --silent --filter @torch/server service-token list --workspace <slug>
//
// `create-token` prints the secret, once, as the only line on stdout (so `TOKEN=$(...)` captures it); everything else
// it says goes to stderr and never holds more than the 11-character prefix. A failure the operator can act on is one
// line on stderr and exit code 1; any other failure prints its name and code only, never its message (a database
// message carries the statement and its parameters).
import { parseArgs } from 'node:util';
import { member, serviceToken, team, workspace } from '@torch/shared/db/schema';
import {
  MAX_ACCOUNT_TEAMS,
  MAX_RATE_LIMIT_PER_MINUTE,
  MIN_RATE_LIMIT_PER_MINUTE,
} from '@torch/shared/mutations/admin';
import { and, eq, inArray } from 'drizzle-orm';
import { createDb, type Orm } from '../db.ts';
import {
  insertServiceAccountRows,
  insertServiceToken,
  lockTeams,
  readServiceAccounts,
  revokeServiceTokenRow,
  type Scope,
  withHandleRetries,
} from '../service-accounts/service.ts';
import { databaseErrorInfo } from '../util/pg-error.ts';

export type ServiceTokenCommand =
  | { kind: 'create-account'; workspace: string; name: string; teams: string[] }
  | {
      kind: 'create-token';
      workspace: string;
      account: string;
      name: string;
      rateLimit: number | undefined;
    }
  | { kind: 'revoke'; workspace: string; account: string; token: string }
  | { kind: 'list'; workspace: string };

/** A problem the operator can fix: its message is for them and holds nothing secret. */
class CliError extends Error {}

const USAGE = [
  'usage: service-token <command> --workspace <slug> ...',
  '  create-account --name <text> --teams <KEY,KEY>',
  '  create-token --account <handle> --name <text> [--rate-limit <1-6000>]',
  '  revoke --account <handle> --token <prefix shown by list>',
  '  list',
  '(DATABASE_URL must be set)',
].join('\n');

const TEAM_KEY = /^[A-Z][A-Z0-9]{0,6}$/;
/** What `list` shows of a token: `trch_` and six characters. Anything longer may be a whole secret: never accepted, never echoed. */
const TOKEN_PREFIX = /^trch_[A-Za-z0-9_-]{6}$/;

export function parseServiceTokenArgs(argv: string[]): ServiceTokenCommand {
  let parsed: ReturnType<typeof read>;
  try {
    parsed = read(argv);
  } catch (error) {
    // Only the shape of the problem (`Unknown option '--x'`): a value the operator typed is never quoted.
    throw new CliError(`invalid arguments (${(error as { code?: string }).code ?? 'parse error'})`);
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (rest.length > 0) throw new CliError('unexpected extra arguments');
  const need = (option: 'workspace' | 'name' | 'account' | 'teams' | 'token'): string => {
    const value = values[option]?.trim();
    if (!value) throw new CliError(`missing required option --${option}`);
    return value;
  };
  const workspaceSlug = need('workspace');

  switch (command) {
    case 'list':
      return { kind: 'list', workspace: workspaceSlug };
    case 'create-account': {
      const teams = need('teams')
        .split(',')
        .map((key) => key.trim().toUpperCase())
        .filter((key) => key !== '');
      if (teams.length === 0 || teams.length > MAX_ACCOUNT_TEAMS) {
        throw new CliError(`--teams takes 1 to ${MAX_ACCOUNT_TEAMS} team keys`);
      }
      if (!teams.every((key) => TEAM_KEY.test(key))) {
        throw new CliError('--teams takes team keys such as ENG,OPS');
      }
      if (new Set(teams).size !== teams.length) throw new CliError('--teams lists a key twice');
      return {
        kind: 'create-account',
        workspace: workspaceSlug,
        name: nameOf(need('name')),
        teams,
      };
    }
    case 'create-token': {
      const raw = values['rate-limit'];
      let rateLimit: number | undefined;
      if (raw !== undefined) {
        rateLimit = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
        if (
          !Number.isInteger(rateLimit) ||
          rateLimit < MIN_RATE_LIMIT_PER_MINUTE ||
          rateLimit > MAX_RATE_LIMIT_PER_MINUTE
        ) {
          throw new CliError(
            `--rate-limit is a whole number of requests per minute, ${MIN_RATE_LIMIT_PER_MINUTE} to ${MAX_RATE_LIMIT_PER_MINUTE}`,
          );
        }
      }
      return {
        kind: 'create-token',
        workspace: workspaceSlug,
        account: need('account'),
        name: nameOf(need('name')),
        rateLimit,
      };
    }
    case 'revoke': {
      const token = need('token');
      if (!TOKEN_PREFIX.test(token)) {
        throw new CliError(
          '--token takes the 11 characters `list` shows (trch_ and six more), never the whole secret',
        );
      }
      return { kind: 'revoke', workspace: workspaceSlug, account: need('account'), token };
    }
    default:
      throw new CliError(
        command ? `unknown command "${command.slice(0, 40)}"` : 'no command given',
      );
  }
}

function read(argv: string[]) {
  return parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      workspace: { type: 'string' },
      name: { type: 'string' },
      teams: { type: 'string' },
      account: { type: 'string' },
      token: { type: 'string' },
      'rate-limit': { type: 'string' },
    },
  });
}

function nameOf(value: string): string {
  if (value.length > 80) throw new CliError('--name is at most 80 characters');
  return value;
}

export type CliResult = { code: number; stdout: string; stderr: string };

/** Runs one command. Never throws: the answer is what to print and the exit code. */
export async function runServiceTokenCli(orm: Orm, argv: string[]): Promise<CliResult> {
  try {
    const command = parseServiceTokenArgs(argv);
    const { stdout, stderr } = await run(orm, command);
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (error instanceof CliError) return { code: 1, stdout: '', stderr: `${error.message}\n` };
    const what = [error instanceof Error ? error.name : 'unknown', databaseErrorInfo(error).code]
      .filter(Boolean)
      .join(' ');
    return { code: 1, stdout: '', stderr: `unexpected failure (${what})\n` };
  }
}

async function workspaceId(orm: Orm, slug: string): Promise<string> {
  const [row] = await orm
    .select({ id: workspace.id })
    .from(workspace)
    .where(eq(workspace.slug, slug));
  if (!row) throw new CliError(`no workspace with slug "${slug}"`);
  return row.id;
}

async function accountByHandle(orm: Orm, ws: string, handle: string) {
  const [row] = await orm
    .select({ id: member.id, handle: member.handle })
    .from(member)
    .where(and(eq(member.workspaceId, ws), eq(member.handle, handle), eq(member.kind, 'service')));
  if (!row) throw new CliError(`no service account "${handle}" in this workspace`);
  return row;
}

async function run(
  orm: Orm,
  command: ServiceTokenCommand,
): Promise<{ stdout: string; stderr: string }> {
  const ws = await workspaceId(orm, command.workspace);
  const scope: Scope = { workspaceId: ws, actorMemberId: null };

  if (command.kind === 'create-account') {
    const rows = await orm
      .select({ id: team.id, key: team.key })
      .from(team)
      .where(and(eq(team.workspaceId, ws), inArray(team.key, command.teams)));
    const missing = command.teams.filter((key) => !rows.some((row) => row.key === key));
    if (missing.length > 0) throw new CliError(`unknown team key ${missing.join(', ')}`);
    const teamIds = rows.map((row) => row.id);

    const accountId = await withHandleRetries(() =>
      orm.transaction(async (tx) => {
        if (!(await lockTeams(tx, ws, teamIds))) throw new CliError('a team vanished, try again');
        return insertServiceAccountRows(tx, scope, { name: command.name, teamIds });
      }),
    );
    const [account] = await readServiceAccounts(orm, ws, { accountId });
    return {
      stdout: `created service account ${account?.handle} (${accountId}) in ${command.teams.join(',')}\n`,
      stderr: '',
    };
  }

  if (command.kind === 'create-token') {
    const account = await accountByHandle(orm, ws, command.account);
    const made = await orm.transaction((tx) =>
      insertServiceToken(tx, scope, account.id, {
        name: command.name,
        ...(command.rateLimit === undefined ? {} : { rateLimitPerMinute: command.rateLimit }),
      }),
    );
    if (!made.ok) {
      throw new CliError(
        made.code === 'not_found'
          ? `no service account "${command.account}" in this workspace`
          : 'the account is deactivated or already holds 20 live tokens',
      );
    }
    return {
      // The secret is the only thing on stdout, and exists nowhere else once this process ends.
      stdout: `${made.value.secret}\n`,
      stderr: `token ${made.value.token.prefix} made for ${account.handle}; the secret on stdout is shown once and cannot be read again\n`,
    };
  }

  if (command.kind === 'revoke') {
    const account = await accountByHandle(orm, ws, command.account);
    const tokens = await orm
      .select({ id: serviceToken.id })
      .from(serviceToken)
      .where(and(eq(serviceToken.memberId, account.id), eq(serviceToken.prefix, command.token)));
    if (tokens.length === 0) throw new CliError(`no token with that prefix on ${account.handle}`);
    if (tokens.length > 1) throw new CliError('that prefix matches more than one token');
    const [token] = tokens;
    const revoked = await orm.transaction((tx) =>
      revokeServiceTokenRow(tx, scope, account.id, token?.id as string),
    );
    if (!revoked.ok) throw new CliError(`no token with that prefix on ${account.handle}`);
    return { stdout: `revoked token ${command.token} of ${account.handle}\n`, stderr: '' };
  }

  const accounts = await readServiceAccounts(orm, ws);
  const keys = new Map(
    (
      await orm.select({ id: team.id, key: team.key }).from(team).where(eq(team.workspaceId, ws))
    ).map((row) => [row.id, row.key]),
  );
  const lines: string[] = [];
  for (const account of accounts) {
    const teams =
      account.teamIds
        .map((id) => keys.get(id) ?? '?')
        .sort()
        .join(',') || '-';
    lines.push(
      `${account.handle}  ${account.name}  teams ${teams}${account.deactivatedAt ? `  deactivated ${account.deactivatedAt}` : ''}`,
    );
    for (const token of account.tokens) {
      lines.push(
        `  ${token.prefix}  ${token.name}  ${token.rateLimitPerMinute}/min  last used ${token.lastUsedAt ?? 'never'}${token.revokedAt ? `  revoked ${token.revokedAt}` : ''}`,
      );
    }
  }
  return { stdout: lines.length > 0 ? `${lines.join('\n')}\n` : '', stderr: '' };
}

if (import.meta.main) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error(`DATABASE_URL is not set (see .env.example)\n${USAGE}`);
    process.exit(1);
  }
  const db = createDb(databaseUrl);
  try {
    const result = await runServiceTokenCli(db.orm, process.argv.slice(2));
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    if (result.code !== 0 && result.stderr.startsWith('invalid arguments')) {
      process.stderr.write(`${USAGE}\n`);
    }
    process.exitCode = result.code;
  } finally {
    await db.close();
  }
}
