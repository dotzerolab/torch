// A table that ships without anyone deciding who may touch it is how a leak starts. Every table of the schema is named
// here, either as the storage of a permission object (OBJECT_TYPES, whose rows live in matrix.test.ts) or as system
// bookkeeping with the reason it has no role-based rule. A new table fails this file until someone writes it down.
import * as schema from '@torch/shared/db/schema';
import { OBJECT_TYPES, type ObjectType } from '@torch/shared/permissions';
import { getTableName, is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

type Coverage = { object: ObjectType } | { system: string };

const TABLE_COVERAGE: Record<string, Coverage> = {
  member: { object: 'member' },
  team: { object: 'team' },
  team_member: { object: 'team_membership' },
  invite: { object: 'invite' },
  invite_team: { object: 'invite' },
  issue: { object: 'issue' },
  issue_label: { object: 'issue' },
  issue_relation: { object: 'issue' },
  issue_subscriber: { object: 'issue' },
  issue_link: { object: 'issue' },
  issue_activity: { object: 'issue' },
  external_ref: { object: 'issue' },
  label: { object: 'label' },
  workflow_state: { object: 'workflow_state' },
  comment: { object: 'comment' },
  comment_edit: { object: 'comment' },
  attachment: { object: 'attachment' },
  document: { object: 'document' },
  document_revision: { object: 'document' },
  saved_view: { object: 'saved_view' },
  issue_template: { object: 'issue_template' },
  workspace: { system: 'the tenant root: every other table hangs off it' },
  login_token: { system: 'sign-in; the auth tests cover it' },
  session: { system: 'sign-in; the auth tests cover it' },
  service_token: { object: 'service_account' },
  audit_log: { system: 'written by the server; there is no read route yet' },
  event: {
    system: 'read by the integrator API (events/read.ts); numbered at commit by event_assign_seq',
  },
  event_sequence: {
    system: 'event numbering; written only by the event_assign_seq trigger',
  },
  idempotency_key: { system: 'server bookkeeping for replayed writes' },
  handoff: {
    system: 'private to sender and recipients; the rules arrive with the handoff permission object',
  },
  handoff_recipient: {
    system: 'private to sender and recipients; the rules arrive with the handoff permission object',
  },
  handoff_attachment: { object: 'handoff' },
  handoff_counter: {
    system: 'numbering of handoffs per workspace; written only by the send service',
  },
  email_outbox: { system: 'email queue; written only by the notification consumer' },
  notification: { object: 'notification' },
  notification_preference: { object: 'notification' },
  notification_cursor: { system: 'how far the notification consumer has read the outbox' },
  cycle: { object: 'cycle' },
  cycle_day: { object: 'cycle' },
  project: { object: 'project' },
  project_team: { object: 'project' },
  project_member: { object: 'project' },
  project_milestone: { object: 'project_milestone' },
  project_update: { object: 'project_update' },
  initiative: { object: 'initiative' },
  initiative_project: { object: 'initiative' },
  member_token: { object: 'member_token' },
  mcp_grant: { object: 'mcp_grant' },
  mcp_call: { object: 'mcp_call' },
  import_connection: { object: 'import' },
  import_run: { object: 'import' },
  import_item: { object: 'import' },
  import_note: { object: 'import' },
  embedded_file: {
    system:
      'a file held by a text; read only through the object that holds it (an issue, document, project, update or initiative), whose access decides',
  },
  oauth_code: { system: 'authorization codes, read only by the token endpoint' },
};

const tables = (Object.values(schema) as unknown[])
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => ({ name: getTableName(table), columns: getTableConfig(table).columns }));
const names = tables.map((table) => table.name);

describe('every table is accounted for by a permission object', () => {
  it('has an entry for every table of the schema', () => {
    expect(names.filter((name) => !(name in TABLE_COVERAGE)).sort()).toEqual([]);
  });

  it('names only tables that exist', () => {
    expect(
      Object.keys(TABLE_COVERAGE)
        .filter((name) => !names.includes(name))
        .sort(),
    ).toEqual([]);
  });

  it('points every table at an object the matrix knows', () => {
    const unknown = Object.entries(TABLE_COVERAGE).flatMap(([name, coverage]) =>
      'object' in coverage && !OBJECT_TYPES.includes(coverage.object) ? [name] : [],
    );
    expect(unknown).toEqual([]);
  });

  it('gives every system table a reason', () => {
    const mute = Object.entries(TABLE_COVERAGE).flatMap(([name, coverage]) =>
      'system' in coverage && coverage.system.trim() === '' ? [name] : [],
    );
    expect(mute).toEqual([]);
  });

  it('keeps workspace_id on every table that belongs to a permission object', () => {
    const without = tables.flatMap((table) => {
      const coverage = TABLE_COVERAGE[table.name];
      const scoped = coverage !== undefined && 'object' in coverage;
      return scoped && !table.columns.some((column) => column.name === 'workspace_id')
        ? [table.name]
        : [];
    });
    expect(without).toEqual([]);
  });
});
