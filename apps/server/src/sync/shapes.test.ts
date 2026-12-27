import type { Actor } from '@torch/shared/permissions';
import { describe, expect, it } from 'vitest';
import {
  issueActivityShape,
  issueDetailShape,
  MEMBER_COLUMNS,
  membersShape,
  myIssuesShape,
  ownMembershipShape,
  type ShapeDefinition,
  teamDataShape,
  teamMembersShape,
  teamScopedShape,
  teamsShape,
  workspaceLabelsShape,
} from './shapes.ts';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const TEAM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SELF = '22222222-2222-4222-8222-222222222222';
const MEMBER_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MEMBER_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const actor = (role: Actor['role'], teamIds: string[]): Actor => ({
  workspaceId: WORKSPACE,
  memberId: '22222222-2222-4222-8222-222222222222',
  role,
  teamIds: new Set(teamIds),
});

// Whatever a shape says, its SQL text must be a constant template: only `$n` placeholders, values in params.
function expectParameterised(shape: ShapeDefinition) {
  expect(shape.where).not.toMatch(/['"]/);
  expect(shape.where).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
  const used = [...shape.where.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  const highest = Math.max(...used);
  expect(shape.params).toHaveLength(highest);
  for (let n = 1; n <= highest; n++) expect(used).toContain(n);
}

describe('teamsShape', () => {
  it('for a guest lists only their teams', () => {
    const shape = teamsShape(actor('guest', [TEAM_B, TEAM_A]));

    expect(shape.table).toBe('team');
    expect(shape.where).toBe('workspace_id = $1 AND id IN ($2, $3)');
    // Sorted, so the same actor always produces the same URL (stable cache key, stable tests).
    expect(shape.params).toEqual([WORKSPACE, TEAM_A, TEAM_B]);
    expectParameterised(shape);
  });

  it('for a member adds public teams to their own', () => {
    const shape = teamsShape(actor('member', [TEAM_A]));

    expect(shape.where).toBe('workspace_id = $1 AND (private = false OR id IN ($2))');
    expect(shape.params).toEqual([WORKSPACE, TEAM_A]);
    expectParameterised(shape);
  });

  it('owners and admins get the same filter as members (private teams stay members-only)', () => {
    for (const role of ['owner', 'admin'] as const) {
      const shape = teamsShape(actor(role, [TEAM_A, TEAM_B]));

      expect(shape.where).toBe('workspace_id = $1 AND (private = false OR id IN ($2, $3))');
      expect(shape.params).toEqual([WORKSPACE, TEAM_A, TEAM_B]);
    }
  });

  it('an empty team list uses the nil uuid so the IN list is never empty', () => {
    const guest = teamsShape(actor('guest', []));
    const member = teamsShape(actor('member', []));

    expect(guest.where).toBe('workspace_id = $1 AND id IN ($2)');
    expect(guest.params).toEqual([WORKSPACE, NIL_UUID]);
    expect(member.where).toBe('workspace_id = $1 AND (private = false OR id IN ($2))');
    expect(member.params).toEqual([WORKSPACE, NIL_UUID]);
  });

  it('selects only the columns the client needs', () => {
    expect(teamsShape(actor('member', [])).columns).toEqual([
      'id',
      'workspace_id',
      'key',
      'name',
      'private',
      'cycles_enabled',
      'triage_enabled',
      'estimate_scale',
      'moving_from',
    ]);
  });

  it('the team shape never carries timezone or cadence: the settings dialog reads them over REST', () => {
    const { columns } = teamsShape(actor('member', []));

    for (const hidden of ['timezone', 'cycle_weeks', 'cycle_start_weekday', 'cycle_start_minute']) {
      expect(columns).not.toContain(hidden);
    }
    expect(columns?.filter((name) => /timezone|cycle_|cadence/i.test(name))).toEqual([]);
  });

  it('never interpolates ids into the SQL text', () => {
    expectParameterised(teamsShape(actor('guest', [TEAM_A, TEAM_B])));
    expectParameterised(teamsShape(actor('member', [])));
  });
});

describe('teamScopedShape', () => {
  it('issues: one shape per team, bound by parameter', () => {
    const shape = teamScopedShape('issues', TEAM_A);

    expect(shape.table).toBe('issue');
    expect(shape.where).toBe('team_id = $1');
    expect(shape.params).toEqual([TEAM_A]);
    expectParameterised(shape);
  });

  it('issue shape columns never include description', () => {
    const { columns } = teamScopedShape('issues', TEAM_A);

    expect(columns).not.toContain('description');
    expect(columns).toEqual([
      'id',
      'workspace_id',
      'team_id',
      'number',
      'title',
      'state_id',
      'priority',
      'assignee_id',
      'creator_id',
      'created_at',
      'updated_at',
      'archived_at',
      'estimate',
      'due_date',
      'parent_id',
      'sort_order',
      'started_at',
      'completed_at',
      'canceled_at',
      'cycle_id',
      'project_id',
      'project_milestone_id',
    ]);
  });

  it('the issue shape carries the three planning columns and still no description', () => {
    const { columns } = teamScopedShape('issues', TEAM_A);

    expect(columns).toEqual(
      expect.arrayContaining(['cycle_id', 'project_id', 'project_milestone_id']),
    );
    expect(columns).not.toContain('description');
  });

  it("the issue shape's columns are exactly the pinned list, with no search column", () => {
    const { columns } = teamScopedShape('issues', TEAM_A);

    // Search is an expression index over title and description: no stored vector, so nothing for the shape to carry.
    expect(columns?.filter((name) => /search|vector|tsv/i.test(name))).toEqual([]);
    expect(columns).toHaveLength(22);
  });

  it('workflow states: one shape per team with the state columns', () => {
    const shape = teamScopedShape('workflow_states', TEAM_B);

    expect(shape.table).toBe('workflow_state');
    expect(shape.where).toBe('team_id = $1');
    expect(shape.params).toEqual([TEAM_B]);
    expect(shape.columns).toEqual([
      'id',
      'workspace_id',
      'team_id',
      'name',
      'type',
      'position',
      'color',
      'archived_at',
    ]);
  });
});

describe('membersShape', () => {
  it('MEMBER_COLUMNS is the pinned allowlist and never holds email or timezone', () => {
    expect(MEMBER_COLUMNS).toEqual([
      'id',
      'workspace_id',
      'name',
      'handle',
      'role',
      'kind',
      'locale',
      'deactivated_at',
      'created_at',
    ]);
    // `kind` is what lets a device keep an integrator's account out of the people pickers while still naming it.
    expect(MEMBER_COLUMNS).toContain('kind');
    expect(MEMBER_COLUMNS).not.toContain('email');
    expect(MEMBER_COLUMNS).not.toContain('timezone');
  });

  it('is built on the member table with exactly the allowlist as columns', () => {
    for (const visible of ['all', [SELF]] as const) {
      const shape = membersShape(actor(visible === 'all' ? 'member' : 'guest', []), visible);

      expect(shape.table).toBe('member');
      expect(shape.columns).toEqual([...MEMBER_COLUMNS]);
      expect(shape.columns).not.toContain('email');
      expect(shape.columns).not.toContain('timezone');
    }
  });

  it('non-guests get the whole workspace: one parameter, no id list', () => {
    for (const role of ['owner', 'admin', 'member'] as const) {
      const shape = membersShape(actor(role, [TEAM_A]), 'all');

      expect(shape.where).toBe('workspace_id = $1');
      expect(shape.where).not.toMatch(/\bid IN\b/i);
      expect(shape.params).toEqual([WORKSPACE]);
      expectParameterised(shape);
    }
  });

  it('a guest lists exactly the ids given, sorted, as parameters only', () => {
    const shape = membersShape(actor('guest', [TEAM_A]), [MEMBER_B, SELF, MEMBER_A]);

    expect(shape.where).toBe('workspace_id = $1 AND id IN ($2, $3, $4)');
    // '2222...' < 'cccc...' < 'dddd...'
    expect(shape.params).toEqual([WORKSPACE, SELF, MEMBER_A, MEMBER_B]);
    expectParameterised(shape);
    // No id ever appears inside the SQL text.
    for (const id of [SELF, MEMBER_A, MEMBER_B]) expect(shape.where).not.toContain(id);
  });

  it('duplicate ids collapse to one parameter', () => {
    const shape = membersShape(actor('guest', [TEAM_A]), [MEMBER_A, MEMBER_A, SELF]);

    expect(shape.where).toBe('workspace_id = $1 AND id IN ($2, $3)');
    expect(shape.params).toEqual([WORKSPACE, SELF, MEMBER_A]);
  });

  it('an empty guest list uses the nil uuid so the IN list is never empty', () => {
    const shape = membersShape(actor('guest', []), []);

    expect(shape.where).toBe('workspace_id = $1 AND id IN ($2)');
    expect(shape.params).toEqual([WORKSPACE, NIL_UUID]);
    expectParameterised(shape);
  });

  it('the workspace id comes from the actor', () => {
    expect(membersShape(actor('member', []), 'all').params[0]).toBe(WORKSPACE);
    expect(membersShape(actor('guest', []), [SELF]).params[0]).toBe(WORKSPACE);
  });

  it('refuses the whole-workspace shape for a guest (fail closed)', () => {
    expect(() => membersShape(actor('guest', [TEAM_A]), 'all')).toThrow();
  });
});

describe('teamMembersShape', () => {
  it('one shape per team on team_member, bound by params[1] only', () => {
    const shape = teamMembersShape(TEAM_A);

    expect(shape.table).toBe('team_member');
    expect(shape.where).toBe('team_id = $1');
    expect(shape.params).toEqual([TEAM_A]);
    expect(shape.columns).toEqual(['team_id', 'member_id', 'workspace_id', 'created_at']);
    expectParameterised(shape);
  });
});

describe('teamDataShape', () => {
  it('labels, issue labels, subscribers and links: one shape per team, bound by parameter', () => {
    for (const [kind, table] of [
      ['labels', 'label'],
      ['issue_labels', 'issue_label'],
      ['issue_subscribers', 'issue_subscriber'],
      ['issue_links', 'issue_link'],
      ['cycles', 'cycle'],
    ] as const) {
      const shape = teamDataShape(kind, TEAM_A);

      expect(shape.table, kind).toBe(table);
      expect(shape.where, kind).toBe('team_id = $1');
      expect(shape.params, kind).toEqual([TEAM_A]);
      expectParameterised(shape);
    }
  });

  it('pins the columns of each shape', () => {
    expect(teamDataShape('labels', TEAM_A).columns).toEqual([
      'id',
      'workspace_id',
      'team_id',
      'parent_id',
      'name',
      'color',
      'is_group',
      'archived_at',
      'created_at',
    ]);
    expect(teamDataShape('issue_labels', TEAM_A).columns).toEqual([
      'workspace_id',
      'team_id',
      'issue_id',
      'label_id',
    ]);
    expect(teamDataShape('issue_subscribers', TEAM_A).columns).toEqual([
      'workspace_id',
      'team_id',
      'issue_id',
      'member_id',
      'created_at',
    ]);
    expect(teamDataShape('issue_links', TEAM_A).columns).toEqual([
      'id',
      'workspace_id',
      'team_id',
      'issue_id',
      'url',
      'title',
      'created_by',
      'created_at',
    ]);
  });

  it('cycles: one shape per team, the window and the lifecycle stamps, never the zone it was computed in', () => {
    const shape = teamDataShape('cycles', TEAM_A);

    expect(shape.table).toBe('cycle');
    expect(shape.where).toBe('team_id = $1');
    expect(shape.params).toEqual([TEAM_A]);
    expectParameterised(shape);
    expect(shape.columns).toEqual([
      'id',
      'workspace_id',
      'team_id',
      'number',
      'name',
      'starts_at',
      'ends_at',
      'started_at',
      'completed_at',
    ]);
    expect(shape.columns).not.toContain('timezone');
  });

  it('relations: rows that start or end in the team, ids only, never a title or a number', () => {
    const shape = teamDataShape('issue_relations', TEAM_A);

    expect(shape.table).toBe('issue_relation');
    expect(shape.where).toBe('team_id = $1 OR related_team_id = $1');
    expect(shape.params).toEqual([TEAM_A]);
    expectParameterised(shape);
    // The team columns are in the where clause only: a client already knows which of its issues are in which team.
    expect(shape.columns).toEqual([
      'id',
      'workspace_id',
      'issue_id',
      'related_issue_id',
      'type',
      'created_by',
      'created_at',
    ]);
    for (const hidden of ['title', 'number', 'description', 'identifier']) {
      expect(shape.columns).not.toContain(hidden);
    }
  });
});

describe('workspaceLabelsShape', () => {
  it('holds the labels of the workspace that belong to no team', () => {
    const shape = workspaceLabelsShape(WORKSPACE);

    expect(shape.table).toBe('label');
    expect(shape.where).toBe('workspace_id = $1 AND team_id IS NULL');
    expect(shape.params).toEqual([WORKSPACE]);
    expect(shape.columns).toEqual(teamDataShape('labels', TEAM_A).columns);
    expectParameterised(shape);
  });
});

describe('per-issue shapes', () => {
  const ISSUE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  it('detail carries the description and nothing else of the issue', () => {
    const shape = issueDetailShape(ISSUE);

    expect(shape.table).toBe('issue');
    expect(shape.where).toBe('id = $1');
    expect(shape.params).toEqual([ISSUE]);
    expect(shape.columns).toEqual(['id', 'workspace_id', 'team_id', 'description']);
    expectParameterised(shape);
  });

  it('activity is the issue_activity rows of one issue', () => {
    const shape = issueActivityShape(ISSUE);

    expect(shape.table).toBe('issue_activity');
    expect(shape.where).toBe('issue_id = $1');
    expect(shape.params).toEqual([ISSUE]);
    expect(shape.columns).toEqual([
      'id',
      'workspace_id',
      'team_id',
      'issue_id',
      'actor_id',
      'client',
      'client_name',
      'type',
      'field',
      'from_value',
      'to_value',
      'created_at',
    ]);
    expectParameterised(shape);
  });
});

describe('ownMembershipShape', () => {
  it("is the actor's own team_member rows, bound by the actor and nothing else", () => {
    const shape = ownMembershipShape(actor('member', [TEAM_A]));

    expect(shape.table).toBe('team_member');
    expect(shape.where).toBe('workspace_id = $1 AND member_id = $2');
    expect(shape.params).toEqual([WORKSPACE, SELF]);
    expect(shape.columns).toEqual(['team_id', 'member_id', 'workspace_id', 'created_at']);
    expectParameterised(shape);
  });

  it('is the same shape for every role: a guest sees only their own rows too', () => {
    for (const role of ['owner', 'admin', 'member', 'guest'] as const) {
      const shape = ownMembershipShape(actor(role, [TEAM_A, TEAM_B]));

      expect(shape.where, role).toBe('workspace_id = $1 AND member_id = $2');
      expect(shape.params, role).toEqual([WORKSPACE, SELF]);
    }
  });
});

describe('myIssuesShape', () => {
  it('is the issues of the given teams that the actor holds or created, bound by parameter', () => {
    const shape = myIssuesShape(actor('member', []), [TEAM_B, TEAM_A]);

    expect(shape.table).toBe('issue');
    // Sorted ids, then the actor once: both conditions of the OR read the same parameter.
    expect(shape.where).toBe(
      'workspace_id = $1 AND team_id IN ($2, $3) AND (assignee_id = $4 OR creator_id = $4)',
    );
    expect(shape.params).toEqual([WORKSPACE, TEAM_A, TEAM_B, SELF]);
    expectParameterised(shape);
  });

  it('takes the workspace and the person from the actor, and the teams only from the loader', () => {
    // The actor object claims a team the loader did not list: the shape follows the loader.
    const shape = myIssuesShape(actor('member', [TEAM_A, TEAM_B]), [TEAM_A]);

    expect(shape.params).toEqual([WORKSPACE, TEAM_A, SELF]);
    expect(shape.where).toBe(
      'workspace_id = $1 AND team_id IN ($2) AND (assignee_id = $3 OR creator_id = $3)',
    );
  });

  it('an empty list uses the nil uuid so the IN list is never empty and matches nothing', () => {
    const shape = myIssuesShape(actor('guest', []), []);

    expect(shape.where).toBe(
      'workspace_id = $1 AND team_id IN ($2) AND (assignee_id = $3 OR creator_id = $3)',
    );
    expect(shape.params).toEqual([WORKSPACE, NIL_UUID, SELF]);
  });

  it('duplicate ids collapse to one parameter, so one visible set is one shape', () => {
    const once = myIssuesShape(actor('member', []), [TEAM_A, TEAM_B]);
    const twice = myIssuesShape(actor('member', []), [TEAM_B, TEAM_A, TEAM_B]);

    expect(twice).toEqual(once);
  });

  it('carries the issue list columns, never the description', () => {
    const { columns } = myIssuesShape(actor('member', []), [TEAM_A]);

    expect(columns).toEqual(teamScopedShape('issues', TEAM_A).columns);
    expect(columns).not.toContain('description');
  });
});
