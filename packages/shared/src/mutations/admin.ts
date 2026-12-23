// What a client may send to administer members, teams and invites, and the refusals those calls can answer.
// Shared so the web validates before sending and the server validates what arrives.
// No Node imports: this file reaches the browser bundle.
import { z } from 'zod';
import { MEMBER_LOCALES, MEMBER_ROLES } from '../db/enums.ts';

/**
 * The refusals of an admin call. The status is the service's to choose (400, 401, 403, 404, 409, 422, 429); an id that
 * is not in the caller's workspace or not visible to them is always `not_found`, never `forbidden`.
 */
export const ADMIN_ERROR_CODES = [
  'unauthenticated',
  'forbidden',
  'not_found',
  'invalid_input',
  'last_owner',
  'already_member',
  'invite_pending',
  'invite_invalid',
  'team_key_taken',
  'handle_taken',
  'private_team_needs_member',
  'rate_limited',
  'invalid_timezone',
  'scope_not_allowed',
  'too_many_tokens',
] as const;
export type AdminErrorCode = (typeof ADMIN_ERROR_CODES)[number];

const name = z.string().trim().min(1).max(80);
const locale = z.enum(MEMBER_LOCALES);
const role = z.enum(MEMBER_ROLES);
/** An id from a request: any case is accepted, the stored lower-case form is what the code compares. */
const id = z.guid().toLowerCase();

/** An IANA zone name such as `Europe/Rome` or `UTC`; offsets (`+01:00`) and abbreviations are not zones. */
function isTimeZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Service accounts take their handle from this prefix (`svc-` and eight hex characters), so a person never may: the
 * profile route refuses it and a handle derived from a name steps around it.
 */
export const RESERVED_HANDLE_PREFIX = 'svc-';

/**
 * Service accounts take an address under this domain (RFC 2606: it never receives mail), `<member id>@service.invalid`.
 * No sign-in link or invitation can go to it, and the member table's own check keeps the two kinds apart.
 */
export const SERVICE_EMAIL_DOMAIN = 'service.invalid';
export const isServiceEmail = (email: string): boolean =>
  email.trim().toLowerCase().endsWith(`@${SERVICE_EMAIL_DOMAIN}`);

const hasAField = (input: Record<string, unknown>) =>
  Object.values(input).some((value) => value !== undefined);
const AT_LEAST_ONE = { message: 'at least one field is required' };

/** Change a member's role. The rules (who may grant what) live in the permission module. */
export const memberRoleInput = z.strictObject({ role });
export type MemberRoleInput = z.infer<typeof memberRoleInput>;

/** A person edits their own profile. Role, email and ids are not profile fields. */
export const profileUpdateInput = z
  .strictObject({
    name: name.optional(),
    handle: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{1,31}$/)
      .refine((handle) => !handle.startsWith(RESERVED_HANDLE_PREFIX), {
        message: 'this handle prefix is reserved',
      })
      .optional(),
    locale: locale.optional(),
    timezone: z.string().refine(isTimeZone, { message: 'not an IANA time zone' }).optional(),
  })
  .refine(hasAField, AT_LEAST_ONE);
export type ProfileUpdateInput = z.infer<typeof profileUpdateInput>;

/** A new team. The key becomes part of every issue identifier and never changes (same rule as the database). */
export const teamCreateInput = z.strictObject({
  key: z.string().regex(/^[A-Z][A-Z0-9]{0,6}$/),
  name,
  private: z.boolean().optional(),
});
export type TeamCreateInput = z.infer<typeof teamCreateInput>;

/** Rename a team or toggle its privacy. `key` is rejected as an unknown field: keys are immutable. */
export const teamUpdateInput = z
  .strictObject({ name: name.optional(), private: z.boolean().optional() })
  .refine(hasAField, AT_LEAST_ONE);
export type TeamUpdateInput = z.infer<typeof teamUpdateInput>;

export const teamMemberInput = z.strictObject({ memberId: id });
export type TeamMemberInput = z.infer<typeof teamMemberInput>;

const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;

export const inviteCreateInput = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  role,
  teamIds: z.array(id).max(20).refine(uniqueIds, { message: 'team ids must be unique' }),
  locale: locale.optional(),
});
export type InviteCreateInput = z.infer<typeof inviteCreateInput>;

export const inviteTokenInput = z.strictObject({ token: z.string().min(1) });
export type InviteTokenInput = z.infer<typeof inviteTokenInput>;

export const inviteAcceptInput = z.strictObject({ token: z.string().min(1), name });
export type InviteAcceptInput = z.infer<typeof inviteAcceptInput>;

/**
 * A handle from a display name: accents stripped, lower-case, spaces to `-`, everything outside `[a-z0-9_-]`
 * dropped, repeats collapsed, edges trimmed, at most 28 characters (room for a `-2` suffix). Fewer than two
 * characters left gives `user`. The reserved service prefix is stepped around (`u-` in front). The result always
 * satisfies the profile handle rule.
 */
export function slugifyHandle(displayName: string): string {
  const handle = displayName
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/_{2,}/g, '_')
    .slice(0, 28)
    .replace(/^[-_]+|[-_]+$/g, '');
  if (handle.startsWith(RESERVED_HANDLE_PREFIX)) {
    return `u-${handle}`.slice(0, 28).replace(/[-_]+$/g, '');
  }
  return handle.length >= 2 ? handle : 'user';
}

// ---- Service accounts and their tokens (P1i) ----

/** The most teams one account lists, the most live (not revoked) tokens it holds, and the range of its rate limit. */
export const MAX_ACCOUNT_TEAMS = 10;
export const MAX_LIVE_TOKENS = 20;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 300;
export const MIN_RATE_LIMIT_PER_MINUTE = 1;
export const MAX_RATE_LIMIT_PER_MINUTE = 6000;

export const serviceAccountCreateInput = z.strictObject({
  name,
  teamIds: z
    .array(id)
    .min(1)
    .max(MAX_ACCOUNT_TEAMS)
    .refine(uniqueIds, { message: 'team ids must be unique' }),
});
export type ServiceAccountCreateInput = z.infer<typeof serviceAccountCreateInput>;

/** The whole list of teams an account is in; the empty list parks it (its tokens work and see nothing). */
export const serviceAccountTeamsInput = z.strictObject({
  teamIds: z
    .array(id)
    .max(MAX_ACCOUNT_TEAMS)
    .refine(uniqueIds, { message: 'team ids must be unique' }),
});
export type ServiceAccountTeamsInput = z.infer<typeof serviceAccountTeamsInput>;

export const serviceTokenCreateInput = z.strictObject({
  name,
  rateLimitPerMinute: z
    .number()
    .int()
    .min(MIN_RATE_LIMIT_PER_MINUTE)
    .max(MAX_RATE_LIMIT_PER_MINUTE)
    .optional(),
});
export type ServiceTokenCreateInput = z.infer<typeof serviceTokenCreateInput>;
