// An invented workspace ("Orchard") for the local stand-in of Linear. Every name, address and text is made up; the
// addresses end in `example.test`. Nothing here comes from a real workspace.
//
// Records are plain objects named like the GraphQL fields they answer. A relation is stored as `<name>Id` (one) or
// `<name>Ids` (many); the stand-in turns them into objects when a document asks for them.

export type Rec = { id: string } & Record<string, unknown>;

export type LinearWorld = {
  organization: { id: string; name: string; urlKey: string; previousUrlKeys: string[] };
  users: Rec[];
  teams: Rec[];
  memberships: Rec[];
  states: Rec[];
  labels: Rec[];
  cycles: Rec[];
  projects: Rec[];
  milestones: Rec[];
  projectUpdates: Rec[];
  initiatives: Rec[];
  initiativeUpdates: Rec[];
  initiativeProjects: Rec[];
  documents: Rec[];
  issues: Rec[];
  relations: Rec[];
  comments: Rec[];
  attachments: Rec[];
  views: Rec[];
  templates: Rec[];
  /** Served by the files host of the stand-in. */
  files: WorldFile[];
};

export type WorldFile = {
  /** Path on the files host, without a leading slash. */
  name: string;
  contentType: string;
  /** Either bytes, or a size to be streamed as zeros (so a 30 MB file is not kept in memory or in the repository). */
  body: Uint8Array | { zeros: number } | null;
  /** The status the host answers with (404 for a file that is gone). */
  status?: number;
};

// ---------------------------------------------------------------- small builders

const DAY = 86_400_000;
const BASE = Date.parse('2025-03-03T09:00:00.000Z');
/** A date `days` after the start of the invented history, as Linear writes it. */
export const at = (days: number, minutes = 0): string =>
  new Date(BASE + days * DAY + minutes * 60_000).toISOString();
const day = (days: number): string => at(days).slice(0, 10);

function rec(id: string, fields: Record<string, unknown>): Rec {
  return { id, archivedAt: null, ...fields };
}

const ID = {
  user: (n: string) => `usr-${n}`,
  team: (n: string) => `team-${n}`,
};

// ---------------------------------------------------------------- the world

export function smallWorld(): LinearWorld {
  // ---- people: 7 people and one application
  const users: Rec[] = [
    person('ada', 'Ada Okafor', 'ada.okafor@example.test', { admin: true, owner: true }),
    person('ben', 'Ben Lindqvist', 'ben.lindqvist@example.test'),
    // Already a member of the workspace the data is brought into: same address.
    person('mara', 'Mara Quintero', 'existing.member@example.test'),
    person('dev', 'Dev Rao', 'dev.rao@example.test', { guest: true }),
    person('eli', 'Eli Moreau', 'eli.moreau@example.test', {
      active: false,
      disableReason: 'suspended',
    }),
    person('farah', 'Farah Haddad', 'farah.haddad@example.test'),
    person('unal', 'Jaspar Ünal', 'jaspar.unal@example.test', { displayName: 'J. Ünal (ops)' }),
    person('sync', 'Sync Bridge', 'sync-bridge@example.test', { app: true }),
  ];

  // ---- teams: ENG public, OPS private, LAB restricted sub-team of OPS, OLD retired, LONGKEYED with a 9-letter key
  const team = (n: string, fields: Record<string, unknown>) =>
    rec(ID.team(n), {
      description: null,
      icon: null,
      color: '#6b7a90',
      timezone: 'Europe/Berlin',
      visibility: 'public',
      private: false,
      retiredAt: null,
      parentId: null,
      createdAt: at(0),
      updatedAt: at(40),
      cyclesEnabled: false,
      cycleDuration: 2,
      cycleCooldownTime: 0,
      cycleStartDay: 1,
      upcomingCycleCount: 2,
      issueEstimationType: 'notUsed',
      issueEstimationAllowZero: false,
      issueEstimationExtended: false,
      defaultIssueEstimate: 0,
      inheritWorkflowStatuses: false,
      inheritIssueEstimation: false,
      triageEnabled: false,
      ...fields,
    });
  const teams: Rec[] = [
    team('eng', {
      key: 'ENG',
      name: 'Engineering',
      displayName: 'Engineering',
      cyclesEnabled: true,
      issueEstimationType: 'fibonacci',
      triageEnabled: true,
    }),
    team('ops', {
      key: 'OPS',
      name: 'Operations',
      displayName: 'Operations',
      visibility: 'private',
      private: true,
      cyclesEnabled: true,
      issueEstimationType: 'tShirt',
    }),
    team('lab', {
      key: 'LAB',
      name: 'Lab',
      displayName: 'Lab',
      visibility: 'restricted',
      private: true,
      parentId: ID.team('ops'),
      issueEstimationType: 'linear',
      inheritWorkflowStatuses: true,
    }),
    team('old', {
      key: 'OLD',
      name: 'Archive Crew',
      displayName: 'Archive Crew',
      retiredAt: at(30),
    }),
    team('long', { key: 'LONGKEYED', name: 'Long Key Team', displayName: 'Long Key Team' }),
  ];

  // Created one after the other, so that Linear's order (oldest first) is the order they are written in.
  teams.forEach((t, i) => {
    t.createdAt = at(0, i);
  });

  const member = (teamName: string, userName: string, owner = false) =>
    rec(`mem-${teamName}-${userName}`, {
      userId: ID.user(userName),
      teamId: ID.team(teamName),
      owner,
      createdAt: at(1),
      updatedAt: at(1),
    });
  const memberships: Rec[] = [
    ...['ada', 'ben', 'mara', 'dev', 'eli'].map((u) => member('eng', u, u === 'ada')),
    ...['ada', 'farah', 'unal'].map((u) => member('ops', u, u === 'ada')),
    ...['ada', 'farah'].map((u) => member('lab', u)),
    ...['ada', 'ben'].map((u) => member('old', u)),
    ...['ben', 'mara'].map((u) => member('long', u)),
  ];

  // ---- workflow states: all seven types; two states named "Done" in one team; LAB inherits from OPS
  const state = (
    team_: string,
    n: string,
    name: string,
    type: string,
    position: number,
    extra: Record<string, unknown> = {},
  ) =>
    rec(`st-${team_}-${n}`, {
      teamId: ID.team(team_),
      name,
      type,
      position,
      color: '#999999',
      description: null,
      inheritedFromId: null,
      createdAt: at(0),
      updatedAt: at(0),
      ...extra,
    });
  const states: Rec[] = [
    state('eng', 'triage', 'Triage', 'triage', 0),
    state('eng', 'backlog', 'Backlog', 'backlog', 1),
    state('eng', 'todo', 'Todo', 'unstarted', 2),
    state('eng', 'progress', 'In Progress', 'started', 3),
    state('eng', 'review', 'In Review', 'started', 4),
    state('eng', 'done', 'Done', 'completed', 5),
    state('eng', 'done2', 'Done', 'completed', 6),
    state('eng', 'canceled', 'Canceled', 'canceled', 7),
    state('eng', 'duplicate', 'Duplicate', 'duplicate', 8),
    state('ops', 'backlog', 'Backlog', 'backlog', 1),
    state('ops', 'todo', 'Todo', 'unstarted', 2),
    state('ops', 'progress', 'In Progress', 'started', 3),
    state('ops', 'done', 'Done', 'completed', 4),
    state('ops', 'canceled', 'Cancelled', 'canceled', 5),
    state('lab', 'backlog', 'Backlog', 'backlog', 1, { inheritedFromId: 'st-ops-backlog' }),
    state('lab', 'progress', 'In Progress', 'started', 3, { inheritedFromId: 'st-ops-progress' }),
    state('lab', 'done', 'Done', 'completed', 4, { inheritedFromId: 'st-ops-done' }),
    state('old', 'backlog', 'Backlog', 'backlog', 1),
    state('old', 'done', 'Done', 'completed', 2),
    state('long', 'backlog', 'Backlog', 'backlog', 1),
    state('long', 'todo', 'Todo', 'unstarted', 2),
    state('long', 'done', 'Done', 'completed', 3),
  ];

  // ---- labels: workspace and team labels, a single-select group and a multi-select group
  const label = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    rec(id, {
      name,
      color: '#3366aa',
      description: null,
      isGroup: false,
      groupType: null,
      teamId: null,
      parentId: null,
      inheritedFromId: null,
      creatorId: ID.user('ada'),
      createdAt: at(2),
      updatedAt: at(2),
      ...extra,
    });
  const labels: Rec[] = [
    label('lbl-bug', 'Bug'),
    label('lbl-customer', 'Customer'),
    label('lbl-front', 'Frontend', { teamId: ID.team('eng') }),
    label('lbl-back', 'Backend', { teamId: ID.team('eng') }),
    label('lbl-area', 'Area', { teamId: ID.team('eng'), isGroup: true, groupType: 'singleSelect' }),
    label('lbl-area-web', 'Web', { teamId: ID.team('eng'), parentId: 'lbl-area' }),
    label('lbl-area-api', 'API', { teamId: ID.team('eng'), parentId: 'lbl-area' }),
    label('lbl-platform', 'Platform', {
      teamId: ID.team('eng'),
      isGroup: true,
      groupType: 'multiSelect',
    }),
    label('lbl-ios', 'iOS', { teamId: ID.team('eng'), parentId: 'lbl-platform' }),
    label('lbl-android', 'Android', { teamId: ID.team('eng'), parentId: 'lbl-platform' }),
    label('lbl-incident', 'Incident', { teamId: ID.team('ops') }),
    label('lbl-lab-incident', 'Incident', {
      teamId: ID.team('lab'),
      inheritedFromId: 'lbl-incident',
    }),
  ];

  // ---- cycles: past, active and future, with daily arrays; one starts an hour before the previous one ends
  const cycleHistory = (n: number, scale: number) =>
    Array.from({ length: n }, (_, i) => Math.round((i + 1) * scale));
  const cycle = (
    team_: string,
    number: number,
    startDay: number,
    lengthDays: number,
    extra: Record<string, unknown> = {},
  ) =>
    rec(`cyc-${team_}-${number}`, {
      teamId: ID.team(team_),
      number,
      name: null,
      description: null,
      startsAt: at(startDay),
      endsAt: at(startDay + lengthDays),
      completedAt: null,
      createdAt: at(startDay - 1),
      updatedAt: at(startDay),
      inheritedFromId: null,
      issueCountHistory: cycleHistory(lengthDays, 1),
      completedIssueCountHistory: cycleHistory(lengthDays, 0.5),
      scopeHistory: cycleHistory(lengthDays, 3),
      completedScopeHistory: cycleHistory(lengthDays, 1.5),
      inProgressScopeHistory: cycleHistory(lengthDays, 1),
      ...extra,
    });
  const cycles: Rec[] = [
    cycle('eng', 1, 3, 14, { completedAt: at(17) }),
    cycle('eng', 2, 17, 14, { completedAt: at(31) }),
    // The clocks change in this window: the next cycle starts one hour before this one ends.
    cycle('eng', 3, 31, 14, { startsAt: at(31), endsAt: at(45, 60) }),
    cycle('eng', 4, 45, 14, { startsAt: at(45), endsAt: at(59) }),
    cycle('eng', 5, 59, 14),
    cycle('ops', 1, 10, 14, { completedAt: at(24), name: 'Spring cleaning' }),
    cycle('ops', 2, 24, 14),
  ];

  // ---- projects over public and private teams, milestones and updates
  const project = (
    id: string,
    name: string,
    teamIds: string[],
    extra: Record<string, unknown> = {},
  ) =>
    rec(id, {
      name,
      description: `${name}: a short summary`,
      content: `# ${name}\n\nLonger text of the project.`,
      icon: 'Rocket',
      color: '#aa5533',
      slugId: id.slice(4),
      url: `https://example.test/orchard/project/${id}`,
      priority: 2,
      sortOrder: 1,
      startDate: day(5),
      targetDate: day(60),
      startedAt: at(5),
      completedAt: null,
      canceledAt: null,
      createdAt: at(4),
      updatedAt: at(40),
      trashed: false,
      creatorId: ID.user('ada'),
      leadId: ID.user('ben'),
      status: { id: 'ps-started', name: 'In Progress', type: 'started' },
      teamIds,
      memberIds: [ID.user('ada'), ID.user('ben')],
      externalLinks: [
        {
          id: `${id}-link-1`,
          label: 'Design notes',
          url: 'https://example.test/notes/1',
          sortOrder: 1,
          createdAt: at(6),
        },
      ],
      ...extra,
    });
  const projects: Rec[] = [
    project('prj-atlas', 'Atlas', [ID.team('eng')]),
    project('prj-harbor', 'Harbor', [ID.team('ops')], {
      leadId: ID.user('farah'),
      memberIds: [ID.user('farah'), ID.user('unal')],
    }),
    project('prj-bridge', 'Bridge', [ID.team('eng'), ID.team('ops')], {
      status: { id: 'ps-planned', name: 'Planned', type: 'planned' },
    }),
    project('prj-lantern', 'Lantern', [ID.team('eng')], {
      archivedAt: at(50),
      trashed: true,
      status: { id: 'ps-canceled', name: 'Canceled', type: 'canceled' },
      canceledAt: at(49),
    }),
  ];
  const milestone = (id: string, projectId: string, name: string, n: number) =>
    rec(id, {
      projectId,
      name,
      description: `${name} milestone`,
      status: n < 2 ? 'done' : 'next',
      sortOrder: n,
      targetDate: day(20 + n * 10),
      createdAt: at(6),
      updatedAt: at(30),
      documentContent: { content: `Notes of ${name}` },
    });
  const milestones: Rec[] = [
    milestone('ms-atlas-1', 'prj-atlas', 'Alpha', 1),
    milestone('ms-atlas-2', 'prj-atlas', 'Beta', 2),
    milestone('ms-harbor-1', 'prj-harbor', 'Pilot', 1),
    milestone('ms-bridge-1', 'prj-bridge', 'Survey', 1),
    milestone('ms-bridge-2', 'prj-bridge', 'Build', 2),
  ];
  const projectUpdate = (id: string, projectId: string, health: string, n: number) =>
    rec(id, {
      projectId,
      body: `Update ${n} on the project.\n\n- done: a thing\n- next: another thing`,
      health,
      url: `https://example.test/orchard/update/${id}`,
      userId: ID.user('ben'),
      createdAt: at(10 + n),
      updatedAt: at(10 + n),
      editedAt: null,
    });
  const projectUpdates: Rec[] = [
    projectUpdate('pu-atlas-1', 'prj-atlas', 'onTrack', 1),
    projectUpdate('pu-atlas-2', 'prj-atlas', 'atRisk', 2),
    projectUpdate('pu-harbor-1', 'prj-harbor', 'onTrack', 1),
    projectUpdate('pu-bridge-1', 'prj-bridge', 'offTrack', 1),
  ];

  // ---- initiatives: one public, one private (its lead team is private)
  const initiative = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    rec(id, {
      name,
      description: `${name} initiative`,
      content: `# ${name}`,
      icon: 'Flag',
      color: '#118855',
      slugId: id.slice(4),
      url: `https://example.test/orchard/initiative/${id}`,
      status: 'Active',
      visibility: 'public',
      priority: 0,
      sortOrder: 1,
      startedAt: at(8),
      completedAt: null,
      targetDate: day(90),
      createdAt: at(7),
      updatedAt: at(40),
      trashed: false,
      creatorId: ID.user('ada'),
      ownerId: ID.user('ada'),
      parentInitiativeId: null,
      leadTeamId: null,
      links: [
        {
          id: `${id}-link-1`,
          label: 'Outline',
          url: 'https://example.test/outline',
          sortOrder: 1,
          createdAt: at(8),
        },
      ],
      ...extra,
    });
  const initiatives: Rec[] = [
    initiative('ini-reliability', 'Reliability', { leadTeamId: ID.team('eng') }),
    initiative('ini-ops-private', 'Operations overhaul', {
      visibility: 'private',
      leadTeamId: ID.team('ops'),
    }),
  ];
  const initiativeUpdates: Rec[] = [
    rec('iu-reliability-1', {
      initiativeId: 'ini-reliability',
      body: 'The first quarter went well.',
      health: 'onTrack',
      url: 'https://example.test/orchard/iu/1',
      userId: ID.user('ada'),
      createdAt: at(30),
      updatedAt: at(30),
      editedAt: null,
    }),
    rec('iu-ops-1', {
      initiativeId: 'ini-ops-private',
      body: 'Private news.',
      health: 'atRisk',
      url: 'https://example.test/orchard/iu/2',
      userId: ID.user('farah'),
      createdAt: at(31),
      updatedAt: at(31),
      editedAt: null,
    }),
  ];
  const initiativeProjects: Rec[] = [
    rec('ip-1', {
      initiativeId: 'ini-reliability',
      projectId: 'prj-atlas',
      sortOrder: 'a',
      createdAt: at(9),
      updatedAt: at(9),
    }),
    rec('ip-2', {
      initiativeId: 'ini-reliability',
      projectId: 'prj-bridge',
      sortOrder: 'b',
      createdAt: at(9),
      updatedAt: at(9),
    }),
    rec('ip-3', {
      initiativeId: 'ini-ops-private',
      projectId: 'prj-harbor',
      sortOrder: 'a',
      createdAt: at(9),
      updatedAt: at(9),
    }),
  ];

  // ---- issues: 40 in all
  const issues: Rec[] = [];
  const counters: Record<string, number> = {};
  const issue = (team_: string, title: string, fields: Record<string, unknown> = {}): Rec => {
    const number = (counters[team_] ?? 0) + 1;
    counters[team_] = number;
    const key = (teams.find((t) => t.id === ID.team(team_))?.key as string) ?? team_.toUpperCase();
    const created = (fields.createdDay as number | undefined) ?? 5 + issues.length;
    const { createdDay: _ignored, ...rest } = fields;
    const stateId = (rest.stateId as string | undefined) ?? `st-${team_}-backlog`;
    const record = rec(`iss-${team_}-${number}`, {
      identifier: `${key}-${number}`,
      number,
      title,
      description: `Description of "${title}".`,
      priority: 0,
      estimate: null,
      sortOrder: number,
      url: `https://example.test/orchard/issue/${key}-${number}`,
      trashed: false,
      dueDate: null,
      createdAt: at(created),
      updatedAt: at(created + 3),
      startedAt: null,
      completedAt: null,
      canceledAt: null,
      autoArchivedAt: null,
      autoClosedAt: null,
      previousIdentifiers: [],
      labelIds: [],
      teamId: ID.team(team_),
      stateId,
      assigneeId: null,
      creatorId: ID.user('ben'),
      delegateId: null,
      parentId: null,
      projectId: null,
      projectMilestoneId: null,
      cycleId: null,
      botActor: null,
      externalUserCreator: null,
      sharedAccess: { isShared: false },
      subscriberIds: [ID.user('ben')],
      stateHistory: [
        { id: `sh-${team_}-${number}-1`, stateId, startedAt: at(created), endedAt: null },
      ],
      ...rest,
    });
    issues.push(record);
    return record;
  };

  // ENG (22): a 6-level sub-issue tree, estimates, labels, cycles, projects
  const e1 = issue('eng', 'Outline the harvest board', {
    description:
      'Overview with a picture: ![pixel](FILES://pixel.png) and a drawing ![logo](FILES://logo.svg).\n\nA video: [demo](FILES://demo.mp4)\n\nNot an image: ![x](FILES://x.png)\n\nGone: ![gone](FILES://gone.png)',
    estimate: 8,
    stateId: 'st-eng-done',
    completedAt: at(20),
    cycleId: 'cyc-eng-1',
    labelIds: ['lbl-front', 'lbl-area-web'],
    projectId: 'prj-atlas',
    projectMilestoneId: 'ms-atlas-1',
    assigneeId: ID.user('ada'),
  });
  const e2 = issue('eng', 'Sketch the picking screen', {
    parentId: e1.id,
    estimate: 5,
    stateId: 'st-eng-done2',
    completedAt: at(21),
    cycleId: 'cyc-eng-1',
    labelIds: ['lbl-front'],
  });
  const e3 = issue('eng', 'Build the picking list', {
    parentId: e2.id,
    estimate: 3,
    stateId: 'st-eng-progress',
    cycleId: 'cyc-eng-3',
    assigneeId: ID.user('ben'),
  });
  const e4 = issue('eng', 'Cache the picking list', {
    parentId: e3.id,
    estimate: 2,
    labelIds: ['lbl-back', 'lbl-ios', 'lbl-android'],
  });
  const e5 = issue('eng', 'Expire the cache', { parentId: e4.id, estimate: 1 });
  const e6 = issue('eng', 'Log cache expiry', {
    parentId: e5.id,
    estimate: 1,
    stateId: 'st-eng-todo',
  });
  issue('eng', 'Fix crash on empty basket', {
    priority: 1,
    labelIds: ['lbl-bug', 'lbl-customer'],
    stateId: 'st-eng-review',
    estimate: 3,
    assigneeId: ID.user('mara'),
    dueDate: day(70),
  });
  issue('eng', 'Translate the label printer', {
    stateId: 'st-eng-canceled',
    canceledAt: at(25),
    estimate: 13,
  });
  issue('eng', 'Duplicate of the picking list', {
    stateId: 'st-eng-duplicate',
    canceledAt: at(26),
  });
  issue('eng', 'Incoming from the form', {
    stateId: 'st-eng-triage',
    creatorId: null,
    botActor: {
      id: 'bot-form',
      name: 'Form Hook',
      type: 'integration',
      subType: null,
      userDisplayName: null,
    },
  });
  issue('eng', 'Reported by a supplier', {
    creatorId: null,
    externalUserCreator: {
      id: 'ext-1',
      name: 'Pat Outsider',
      displayName: 'pat',
      email: 'pat.outsider@example.test',
    },
  });
  issue('eng', 'Created by a deleted account', { creatorId: null });
  issue('eng', 'Rotate the access list', {
    archivedAt: at(80),
    autoArchivedAt: at(80),
    stateId: 'st-eng-done',
    completedAt: at(33),
    estimate: 2,
  });
  issue('eng', 'Old note, archived', {
    archivedAt: at(81),
    autoArchivedAt: at(81),
    stateId: 'st-eng-done',
    completedAt: at(34),
  });
  const trashed = issue('eng', 'Thrown away by mistake', { trashed: true, archivedAt: at(40) });
  issue('eng', 'Moved here from operations', { previousIdentifiers: ['OPS-9'], estimate: 21 });
  issue('eng', 'Release the spring build', {
    estimate: 5,
    projectId: 'prj-bridge',
    cycleId: 'cyc-eng-5',
    labelIds: ['lbl-area-api'],
  });
  issue('eng', 'Text with <script>alert(1)</script> and [click](javascript:alert(1))', {
    description:
      'Hostile <script>alert(1)</script> text\n\n[click me](javascript:alert(1))\n\n<img src=x onerror=alert(1)>',
  });
  issue('eng', 'Name with a bidirectional override \u202Eevil.png', {
    description: 'Contains a NUL here: \u0000 and a lone surrogate: \ud800 end.',
  });
  issue('eng', 'Subscribed by many', {
    subscriberIds: Array.from(
      { length: 23 },
      (_, i) => (i < 5 ? users[i]?.id : `usr-extra-${i}`) as string,
    ),
  });
  issue('eng', 'Long text', { description: 'x'.repeat(30_000) });
  issue('eng', 'With a long history', {
    stateHistory: Array.from({ length: 24 }, (_, i) => ({
      id: `sh-long-${i}`,
      stateId: i % 2 ? 'st-eng-todo' : 'st-eng-progress',
      startedAt: at(10 + i),
      endedAt: i === 23 ? null : at(11 + i),
    })),
  });
  // OPS (8, private)
  const o1 = issue('ops', 'Schedule the cold room check', {
    estimate: 2,
    stateId: 'st-ops-progress',
    labelIds: ['lbl-incident'],
    cycleId: 'cyc-ops-2',
    projectId: 'prj-harbor',
  });
  issue('ops', 'Replace the door seal', {
    parentId: o1.id,
    estimate: 3,
    stateId: 'st-ops-done',
    completedAt: at(30),
  });
  issue('ops', 'Parent lives in another team', { parentId: e1.id, estimate: 5 });
  issue('ops', 'Order spare crates', { estimate: 1 });
  issue('ops', 'Close the night shift report', { stateId: 'st-ops-canceled', canceledAt: at(33) });
  issue('ops', 'Cold room alarm', {
    priority: 1,
    labelIds: ['lbl-incident'],
    projectId: 'prj-bridge',
  });
  issue('ops', 'Truck booking', { estimate: 8 });
  issue('ops', 'Pallet count', { estimate: 3 });
  // LAB (3, restricted)
  issue('lab', 'Taste test of the new jam', { estimate: 2.5, stateId: 'st-lab-progress' });
  issue('lab', 'Recipe card', { stateId: 'st-lab-done', completedAt: at(35) });
  issue('lab', 'Label for the jars', { labelIds: ['lbl-lab-incident'] });
  // OLD (4, retired)
  issue('old', 'Close the books of the old shop', { stateId: 'st-old-done', completedAt: at(12) });
  issue('old', 'Archive the paper files', { stateId: 'st-old-done', completedAt: at(13) });
  issue('old', 'Hand over the keys', { stateId: 'st-old-done', completedAt: at(14) });
  issue('old', 'Sell the shelving');
  // LONGKEYED (3)
  issue('long', 'Check the long key', { stateId: 'st-long-todo' });
  issue('long', 'Second thing to check');
  issue('long', 'Third thing to check', { stateId: 'st-long-done', completedAt: at(40) });

  // ---- relations, every type in both directions
  const relation = (id: string, type: string, from: Rec, to: Rec) =>
    rec(id, {
      type,
      issueId: from.id,
      relatedIssueId: to.id,
      createdAt: at(15),
      updatedAt: at(15),
    });
  const relations: Rec[] = [
    relation('rel-1', 'blocks', e3, e4),
    relation('rel-2', 'blocks', e4, e3),
    relation('rel-3', 'duplicate', issues[8] as Rec, e3),
    relation('rel-4', 'duplicate', e3, issues[8] as Rec),
    relation('rel-5', 'related', e1, e6),
    relation('rel-6', 'related', e6, e1),
    relation('rel-7', 'similar', e5, e6),
    relation('rel-8', 'similar', e6, e5),
    // Across teams: an engineering issue related to an operations one.
    relation('rel-9', 'related', e2, o1),
  ];

  // ---- documents
  const document = (id: string, title: string, extra: Record<string, unknown>) =>
    rec(id, {
      title,
      content: `# ${title}\n\nBody of the document.`,
      icon: null,
      color: null,
      slugId: id.slice(4),
      url: `https://example.test/orchard/doc/${id}`,
      sortOrder: 1,
      trashed: false,
      isWorkspaceLevel: false,
      createdAt: at(12),
      updatedAt: at(13),
      hiddenAt: null,
      creatorId: ID.user('ada'),
      updatedById: ID.user('ada'),
      personalUserId: null,
      teamId: null,
      projectId: null,
      initiativeId: null,
      cycleId: null,
      parentDocumentId: null,
      issueId: null,
      ...extra,
    });
  const documents: Rec[] = [
    document('doc-team', 'Engineering handbook', { teamId: ID.team('eng') }),
    document('doc-project', 'Atlas brief', { projectId: 'prj-atlas' }),
    document('doc-issue', 'Notes on the picking list', { issueId: e3.id }),
    document('doc-workspace', 'House rules', { isWorkspaceLevel: true }),
    document('doc-personal', 'My private scratchpad', { personalUserId: ID.user('ada') }),
    document('doc-ops', 'Cold room procedure', { teamId: ID.team('ops') }),
    document('doc-trashed', 'Deleted page', {
      teamId: ID.team('eng'),
      trashed: true,
      archivedAt: at(45),
    }),
  ];

  // ---- comments: 60
  const comments: Rec[] = [];
  const comment = (
    id: string,
    target: Record<string, unknown>,
    body: string,
    extra: Record<string, unknown> = {},
  ) =>
    comments.push(
      rec(id, {
        body,
        createdAt: at(16 + comments.length / 4),
        updatedAt: at(16 + comments.length / 4),
        editedAt: null,
        resolvedAt: null,
        quotedText: null,
        url: `https://example.test/orchard/comment/${id}`,
        userId: ID.user('ben'),
        botActor: null,
        externalUser: null,
        parentId: null,
        resolvingUserId: null,
        resolvingCommentId: null,
        reactions: [],
        ...target,
        ...extra,
      }),
    );
  const onIssue = (i: Rec) => ({ issueId: i.id });
  // 40 comments on issues, with threads and every kind of author
  const eng = issues.filter((i) => i.teamId === ID.team('eng')).slice(0, 12);
  eng.forEach((i, n) => {
    comment(`cmt-${n}-root`, onIssue(i), `Root comment ${n} on ${i.identifier}.`, {
      userId: ID.user(n % 2 ? 'ada' : 'mara'),
    });
  });
  eng.slice(0, 6).forEach((_, n) => {
    comment(`cmt-${n}-reply`, onIssue(eng[n] as Rec), `Reply to comment ${n}.`, {
      parentId: `cmt-${n}-root`,
      userId: ID.user('ben'),
    });
  });
  comment('cmt-resolved', onIssue(e3), 'Is this still needed?', {
    resolvedAt: at(22),
    resolvingUserId: ID.user('ada'),
    resolvingCommentId: 'cmt-2-reply',
  });
  comment('cmt-reactions', onIssue(e3), 'Nice work!', {
    reactions: [
      { id: 'rx-1', emoji: '+1', userId: ID.user('ada'), externalUser: null, createdAt: at(23) },
      { id: 'rx-2', emoji: 'tada', userId: ID.user('mara'), externalUser: null, createdAt: at(23) },
      {
        id: 'rx-3',
        emoji: 'orchard_apple',
        userId: ID.user('ben'),
        externalUser: null,
        createdAt: at(23),
      },
    ],
  });
  comment('cmt-no-author', onIssue(e1), 'Written by an account that no longer exists.', {
    userId: null,
  });
  comment('cmt-bot', onIssue(e1), 'Deployed to staging.', {
    userId: null,
    botActor: {
      id: 'bot-ci',
      name: 'Build Bot',
      type: 'integration',
      subType: null,
      userDisplayName: null,
    },
  });
  comment('cmt-outside', onIssue(e1), 'Thanks, this fixes it for us.', {
    userId: null,
    externalUser: {
      id: 'ext-1',
      name: 'Pat Outsider',
      displayName: 'pat',
      email: 'pat.outsider@example.test',
    },
  });
  comment('cmt-long', onIssue(e2), `${'long '.repeat(4_800)}`.slice(0, 24_000));
  comment('cmt-inline', { documentContent: { issueId: e1.id } }, 'This sentence needs a source.', {
    quotedText: 'Description of "Outline the harvest board".',
  });
  comment(
    'cmt-hostile',
    onIssue(e2),
    'Click <script>alert(1)</script> or [here](javascript:alert(1)). Name: \u202Efdp.exe and NUL:\u0000 end.',
  );
  comment('cmt-ops-1', onIssue(o1), 'Private comment in the operations team.', {
    userId: ID.user('farah'),
  });
  comment(
    'cmt-ops-2',
    onIssue(issues.find((i) => i.identifier === 'OPS-6') as Rec),
    'Alarm fired twice.',
    { userId: ID.user('unal') },
  );
  comment(
    'cmt-lab-1',
    onIssue(issues.find((i) => i.identifier === 'LAB-1') as Rec),
    'Tastes of apple.',
    { userId: ID.user('farah') },
  );
  comment('cmt-trashed', onIssue(trashed), 'Comment on a thrown away issue.');
  // on projects, project updates, documents, initiatives and initiative updates
  comment('cmt-project-1', { projectId: 'prj-atlas' }, 'Looks good.');
  comment('cmt-project-2', { projectId: 'prj-harbor' }, 'Needs the cold room first.', {
    userId: ID.user('farah'),
  });
  comment('cmt-pu-1', { projectUpdateId: 'pu-atlas-1' }, 'Thanks for the update.');
  comment('cmt-pu-2', { projectUpdateId: 'pu-harbor-1' }, 'Noted.', { userId: ID.user('unal') });
  comment(
    'cmt-doc-1',
    { documentContent: { documentId: 'doc-team' } },
    'Please add a section on releases.',
  );
  comment(
    'cmt-doc-2',
    { documentContent: { documentId: 'doc-workspace' } },
    'Agreed on the rules.',
  );
  comment(
    'cmt-doc-3',
    { documentContent: { documentId: 'doc-ops' } },
    'Check the temperature twice.',
    { userId: ID.user('farah') },
  );
  comment('cmt-ini-1', { initiativeId: 'ini-reliability' }, 'Worth doing.');
  comment('cmt-ini-2', { initiativeId: 'ini-ops-private' }, 'Private discussion.', {
    userId: ID.user('farah'),
  });
  comment('cmt-iu-1', { initiativeUpdateId: 'iu-reliability-1' }, 'Great progress.');
  // fill up to 60
  for (let n = 0; comments.length < 60; n++) {
    comment(`cmt-extra-${n}`, onIssue(issues[n % 12] as Rec), `Another comment, number ${n}.`, {
      userId: ID.user(n % 3 ? 'ada' : 'mara'),
    });
  }

  // ---- links (attachments): pull requests, tickets and one that points to an uploaded file
  const attachment = (
    id: string,
    issueRec: Rec,
    title: string,
    url: string,
    sourceType: string | null,
  ) =>
    rec(id, {
      issueId: issueRec.id,
      title,
      subtitle: null,
      url,
      sourceType,
      creatorId: ID.user('ben'),
      externalUserCreator: null,
      createdAt: at(18),
      updatedAt: at(18),
    });
  const attachments: Rec[] = [
    attachment('att-1', e1, 'Add the harvest board', 'https://example.test/code/pull/1', 'github'),
    attachment(
      'att-2',
      e2,
      'Picking screen sketch',
      'https://example.test/design/frame/2',
      'figma',
    ),
    attachment(
      'att-3',
      e3,
      'Support ticket 4411',
      'https://example.test/support/tickets/4411',
      'zendesk',
    ),
    attachment('att-4', e3, 'Spec as a file', 'FILES://spec.pdf', null),
    attachment('att-5', o1, 'Cold room log', 'https://example.test/ops/logs/1', null),
    attachment(
      'att-6',
      issues.find((i) => i.identifier === 'LAB-1') as Rec,
      'Tasting notes',
      'https://example.test/lab/notes',
      null,
    ),
  ];

  // ---- views and templates
  const view = (id: string, name: string, extra: Record<string, unknown>) =>
    rec(id, {
      name,
      description: null,
      color: null,
      icon: null,
      modelName: 'Issue',
      shared: true,
      slugId: id.slice(4),
      filterData: { priority: { eq: 1 } },
      projectFilterData: null,
      initiativeFilterData: null,
      createdAt: at(11),
      updatedAt: at(11),
      teamId: null,
      ownerId: ID.user('ada'),
      creatorId: ID.user('ada'),
      ...extra,
    });
  const views: Rec[] = [
    view('view-eng-urgent', 'Urgent in engineering', { teamId: ID.team('eng') }),
    view('view-workspace', 'Everything open', {
      filterData: { state: { type: { nin: ['completed', 'canceled'] } } },
    }),
    view('view-projects', 'Active projects', {
      modelName: 'Project',
      filterData: {},
      projectFilterData: { status: { type: { eq: 'started' } } },
    }),
    view('view-initiatives', 'Initiatives of the year', {
      modelName: 'Initiative',
      filterData: {},
      initiativeFilterData: { status: { eq: 'Active' } },
    }),
    view('view-personal', 'My own list', {
      shared: false,
      ownerId: ID.user('ada'),
      creatorId: ID.user('ada'),
    }),
    view('view-ops', 'Operations alarms', { teamId: ID.team('ops') }),
  ];
  const template = (id: string, type: string, extra: Record<string, unknown> = {}) =>
    rec(id, {
      name: `Template ${type}`,
      type,
      description: null,
      content: `Body of the ${type} template.`,
      templateData: { title: `From ${type}` },
      sortOrder: 1,
      createdAt: at(3),
      updatedAt: at(3),
      teamId: null,
      creatorId: ID.user('ada'),
      ...extra,
    });
  const templates: Rec[] = [
    template('tpl-issue', 'issue', { teamId: ID.team('eng') }),
    template('tpl-document', 'document'),
    template('tpl-project', 'project'),
    template('tpl-recurring', 'recurringIssue', { teamId: ID.team('eng') }),
    template('tpl-release', 'releaseNote'),
    template('tpl-ops', 'issue', { teamId: ID.team('ops') }),
  ];

  // ---- files, served by the files host
  const png = Uint8Array.from(
    atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    ),
    (c) => c.charCodeAt(0),
  );
  const text = (s: string) => new TextEncoder().encode(s);
  const files: WorldFile[] = [
    { name: 'pixel.png', contentType: 'image/png', body: png },
    {
      name: 'logo.svg',
      contentType: 'image/svg+xml',
      body: text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>alert(1)</script></svg>',
      ),
    },
    {
      name: 'spec.pdf',
      contentType: 'application/pdf',
      body: text('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'),
    },
    { name: 'demo.mp4', contentType: 'video/mp4', body: { zeros: 30 * 1024 * 1024 } },
    {
      name: 'x.png',
      contentType: 'image/png',
      body: text('<!doctype html><script>alert(1)</script>'),
    },
    { name: 'gone.png', contentType: 'text/plain', body: text('not found'), status: 404 },
  ];

  return {
    organization: {
      id: 'org-orchard',
      name: 'Orchard',
      urlKey: 'orchard',
      previousUrlKeys: ['orchard-old'],
    },
    users,
    teams,
    memberships,
    states,
    labels,
    cycles,
    projects,
    milestones,
    projectUpdates,
    initiatives,
    initiativeUpdates,
    initiativeProjects,
    documents,
    issues,
    relations,
    comments,
    attachments,
    views,
    templates,
    files,
  };
}

function person(
  name: string,
  fullName: string,
  email: string,
  extra: Record<string, unknown> = {},
): Rec {
  return rec(ID.user(name), {
    name: fullName,
    displayName: fullName.split(' ')[0]?.toLowerCase() ?? name,
    email,
    active: true,
    admin: false,
    owner: false,
    guest: false,
    app: false,
    description: null,
    title: null,
    timezone: 'Europe/Berlin',
    createdAt: at(0),
    updatedAt: at(1),
    ...extra,
  });
}

// ---------------------------------------------------------------- changes made while a reader is working

function issueOf(world: LinearWorld, id: string): Rec {
  const found = world.issues.find((issue) => issue.id === id);
  if (!found) throw new Error(`no issue ${id} in the world`);
  return found;
}

let tick = 0;
/** A time later than any in the invented history, and later at each call, so "changed" is visible in `updatedAt`. */
const later = (): string => at(200, ++tick);

/** Changes fields of an issue, the way an edit in Linear does. */
export function editIssue(world: LinearWorld, id: string, patch: Record<string, unknown>): Rec {
  return Object.assign(issueOf(world, id), patch, { updatedAt: later() });
}

/** Deleted in Linear: archived and trashed, still returned when archived objects are asked for. */
export function trashIssue(world: LinearWorld, id: string): Rec {
  return Object.assign(issueOf(world, id), {
    trashed: true,
    archivedAt: later(),
    updatedAt: later(),
  });
}

/** Gone for good (the thirty days of the trash are over): not returned at all. */
export function forgetIssue(world: LinearWorld, id: string): void {
  world.issues = world.issues.filter((issue) => issue.id !== id);
}

/** Moves an issue to another team: new number and identifier, the old identifier is kept as a previous one. */
export function moveIssue(world: LinearWorld, id: string, teamId: string): Rec {
  const issue = issueOf(world, id);
  const target = world.teams.find((t) => t.id === teamId);
  if (!target) throw new Error(`no team ${teamId} in the world`);
  const number =
    Math.max(0, ...world.issues.filter((i) => i.teamId === teamId).map((i) => i.number as number)) +
    1;
  const backlog = world.states.find((s) => s.teamId === teamId && s.type === 'backlog');
  return Object.assign(issue, {
    previousIdentifiers: [...(issue.previousIdentifiers as string[]), issue.identifier as string],
    teamId,
    number,
    identifier: `${target.key as string}-${number}`,
    stateId: backlog?.id ?? issue.stateId,
    parentId: null,
    cycleId: null,
    updatedAt: later(),
  });
}

/** A new comment on an issue; its time is later than every other. */
export function addComment(
  world: LinearWorld,
  issueId: string,
  body: string,
  extra: Record<string, unknown> = {},
): Rec {
  issueOf(world, issueId);
  const comment: Rec = {
    id: `cmt-new-${world.comments.length}`,
    archivedAt: null,
    body,
    createdAt: later(),
    updatedAt: later(),
    editedAt: null,
    resolvedAt: null,
    quotedText: null,
    url: 'https://example.test/orchard/comment/new',
    userId: ID.user('ben'),
    botActor: null,
    externalUser: null,
    parentId: null,
    resolvingUserId: null,
    resolvingCommentId: null,
    reactions: [],
    issueId,
    ...extra,
  };
  world.comments.push(comment);
  return comment;
}

/** The person stops seeing a team: they leave it, so a key of theirs no longer returns its objects. */
export function revokeTeam(world: LinearWorld, userName: string, teamId: string): void {
  world.memberships = world.memberships.filter(
    (m) => !(m.userId === ID.user(userName) && m.teamId === teamId),
  );
}
