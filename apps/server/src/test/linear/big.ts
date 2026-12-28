// A generated workspace of the source, as large as asked, for measuring a move and for running one in CI. Every name,
// address and text is made up. The records have the shape of the small world's, so the stand-in answers for them; start
// it with `still: true`, since nothing changes this world while it is read.
import { at, type LinearWorld, type Rec, smallWorld, type WorldFile } from './fixtures.ts';

export type BigSize = {
  people: number;
  teams: number;
  /** Issues of the first team; the rest are shared by the others. */
  largest: number;
  issues: number;
  comments: number;
  /** Files in issue texts, each of `fileBytes`, and one more of `bigBytes`. */
  files: number;
  fileBytes: number;
  bigBytes: number;
};

/** The size the move is measured at, and the one CI runs it at. */
export const TARGET: BigSize = {
  people: 60,
  teams: 15,
  largest: 8_000,
  issues: 20_000,
  comments: 100_000,
  files: 10_000,
  fileBytes: 200_000,
  bigBytes: 400_000_000,
};
export const SMALL: BigSize = {
  people: 20,
  teams: 5,
  largest: 800,
  issues: 2_000,
  comments: 10_000,
  files: 200,
  fileBytes: 20_000,
  bigBytes: 2_000_000,
};

const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** `BA`, `BB`, ... : the keys of the teams, in order; the first is the largest. */
export const bigTeamKey = (n: number): string => `B${letters[n] ?? n}`;
export const bigTeamIds = (size: BigSize): string[] =>
  Array.from({ length: size.teams }, (_, n) => `team-big-${n}`);

const paragraph =
  'The counts of the morning shift were taken again after the delivery, and the figures of the two crates that had been left in the yard were added by hand. ';

export function bigWorld(size: BigSize): LinearWorld {
  const base = smallWorld();
  const pick = <T extends Rec>(rows: T[]): T => {
    const [first] = rows;
    if (!first) throw new Error('the small world has no record of this kind to copy');
    return first;
  };
  const like = {
    user: pick(base.users),
    team: pick(base.teams),
    membership: pick(base.memberships),
    state: pick(base.states),
    label: pick(base.labels),
    cycle: pick(base.cycles),
    project: pick(base.projects),
    milestone: pick(base.milestones),
    update: pick(base.projectUpdates),
    document: pick(base.documents),
    issue: pick(base.issues),
    comment: pick(base.comments),
    relation: pick(base.relations),
    attachment: pick(base.attachments),
  };

  // ---- people: the first is the one whose key reads everything
  const users: Rec[] = [like.user];
  for (let n = 1; n < size.people; n++)
    users.push({
      ...like.user,
      id: `usr-big-${n}`,
      name: `Person Number ${n}`,
      displayName: `person${n}`,
      email: `person${n}@example.test`,
      admin: false,
      owner: false,
    });
  const userId = (n: number) => (users[n % users.length] as Rec).id;

  const teams: Rec[] = [];
  const memberships: Rec[] = [];
  const states: Rec[] = [];
  const labels: Rec[] = [];
  const cycles: Rec[] = [];
  const STATES = [
    ['backlog', 'Backlog'],
    ['unstarted', 'Todo'],
    ['started', 'In Progress'],
    ['completed', 'Done'],
    ['canceled', 'Canceled'],
  ] as const;
  for (let t = 0; t < size.teams; t++) {
    const id = `team-big-${t}`;
    // Every fifth team is private: a few of the people are in it.
    const closed = t % 5 === 4;
    teams.push({
      ...like.team,
      id,
      key: bigTeamKey(t),
      name: `Team Number ${t}`,
      displayName: `Team Number ${t}`,
      visibility: closed ? 'private' : 'public',
      private: closed,
      parentId: null,
      retiredAt: null,
      createdAt: at(0, t),
      cyclesEnabled: true,
      triageEnabled: false,
      issueEstimationType: 'fibonacci',
    });
    for (let p = 0; p < size.people; p++) {
      if (p !== 0 && (p + t) % (closed ? 6 : 3) !== 0) continue;
      memberships.push({
        ...like.membership,
        id: `mem-big-${t}-${p}`,
        userId: userId(p),
        teamId: id,
        owner: p === 0,
      });
    }
    STATES.forEach(([type, name], position) => {
      states.push({
        ...like.state,
        id: `st-big-${t}-${position}`,
        teamId: id,
        name,
        type,
        position,
        inheritedFromId: null,
      });
    });
    for (let l = 0; l < 3; l++)
      labels.push({
        ...like.label,
        id: `lbl-big-${t}-${l}`,
        name: `Label ${l} of team ${t}`,
        teamId: id,
        parentId: null,
        isGroup: false,
        groupType: null,
        inheritedFromId: null,
      });
    for (let c = 1; c <= 6; c++)
      cycles.push({
        ...like.cycle,
        id: `cyc-big-${t}-${c}`,
        teamId: id,
        number: c,
        name: null,
        startsAt: at(14 * c),
        endsAt: at(14 * c + 14),
        completedAt: c < 4 ? at(14 * c + 14) : null,
      });
  }

  const PROJECTS = size.teams * 2;
  const projects: Rec[] = [];
  const milestones: Rec[] = [];
  const projectUpdates: Rec[] = [];
  for (let p = 0; p < PROJECTS; p++) {
    const id = `prj-big-${p}`;
    projects.push({
      ...like.project,
      id,
      name: `Project Number ${p}`,
      slugId: `big-${p}`,
      teamIds: [`team-big-${p % size.teams}`],
      memberIds: [userId(p), userId(p + 1)],
      leadId: userId(p),
      content: `# Project ${p}\n\n${paragraph.repeat(10)}`,
      externalLinks: [],
    });
    for (let n = 1; n <= 2; n++) {
      milestones.push({
        ...like.milestone,
        id: `ms-big-${p}-${n}`,
        projectId: id,
        name: `Milestone ${n}`,
        sortOrder: n,
      });
      projectUpdates.push({
        ...like.update,
        id: `pu-big-${p}-${n}`,
        projectId: id,
        userId: userId(p),
      });
    }
  }

  const documents: Rec[] = [];
  for (let d = 0; d < size.teams * 6; d++)
    documents.push({
      ...like.document,
      id: `doc-big-${d}`,
      title: `Document Number ${d}`,
      slugId: `big-doc-${d}`,
      teamId: `team-big-${d % size.teams}`,
      content: `# Document ${d}\n\n${paragraph.repeat(20)}`,
    });

  // ---- issues: the first team holds `largest`, the others share the rest
  const issues: Rec[] = [];
  const perOther = Math.floor((size.issues - size.largest) / (size.teams - 1));
  const files: WorldFile[] = [];
  const everyNth = Math.max(1, Math.floor(size.issues / Math.max(1, size.files)));
  let filed = 0;
  for (let t = 0; t < size.teams; t++) {
    const own =
      t === 0
        ? size.largest
        : t === size.teams - 1
          ? size.issues - size.largest - perOther * (size.teams - 2)
          : perOther;
    for (let number = 1; number <= own; number++) {
      const n = issues.length;
      const state = `st-big-${t}-${n % 5}`;
      let description = paragraph.repeat(1 + (n % 9));
      if (n % everyNth === 0 && filed < size.files) {
        const name = `file-${filed}.bin`;
        files.push({
          name,
          contentType: 'application/octet-stream',
          body: { zeros: size.fileBytes },
        });
        description += `\n\n[file ${filed}](FILES://${name})`;
        filed++;
      }
      if (n === 1) description += '\n\n[the recording](FILES://recording.bin)';
      issues.push({
        ...like.issue,
        id: `iss-big-${n}`,
        identifier: `${bigTeamKey(t)}-${number}`,
        number,
        title: `Count the crates of bay ${n}`,
        description,
        sortOrder: number,
        teamId: `team-big-${t}`,
        stateId: state,
        stateHistory: [{ id: `sh-big-${n}`, stateId: state, startedAt: at(20), endedAt: null }],
        labelIds: n % 2 ? [`lbl-big-${t}-${n % 3}`] : [],
        cycleId: n % 3 === 0 ? `cyc-big-${t}-${1 + (n % 6)}` : null,
        projectId: n % 7 === 0 ? `prj-big-${t}` : null,
        projectMilestoneId: null,
        // One issue in ten is a sub-issue of the one before it, in the same team.
        parentId: n % 10 === 5 && number > 1 ? `iss-big-${n - 1}` : null,
        assigneeId: n % 4 ? userId(n) : null,
        creatorId: userId(n + 1),
        subscriberIds: [userId(n), userId(n + 2)],
        previousIdentifiers: [],
        estimate: [null, 1, 2, 3, 5, 8][n % 6] ?? null,
        createdAt: at(30, n),
        updatedAt: at(31, n),
        completedAt: n % 5 === 3 ? at(32, n) : null,
        canceledAt: n % 5 === 4 ? at(32, n) : null,
      });
    }
  }
  files.push({
    name: 'recording.bin',
    contentType: 'application/octet-stream',
    body: { zeros: size.bigBytes },
  });

  const comments: Rec[] = [];
  for (let n = 0; n < size.comments; n++)
    comments.push({
      ...like.comment,
      id: `cmt-big-${n}`,
      issueId: (issues[n % issues.length] as Rec).id,
      // Every other comment after an issue's first answers that first one: a thread.
      parentId: n >= issues.length && n % 2 === 0 ? `cmt-big-${n % issues.length}` : null,
      body: `Comment ${n}. ${paragraph}`,
      userId: userId(n),
      createdAt: at(40, n),
      updatedAt: at(40, n),
    });

  const relations: Rec[] = [];
  for (let n = 0; n + 1 < Math.min(issues.length, 2_000); n += 2)
    relations.push({
      ...like.relation,
      id: `rel-big-${n}`,
      type: 'related',
      issueId: (issues[n] as Rec).id,
      relatedIssueId: (issues[n + 1] as Rec).id,
    });
  const attachments: Rec[] = [];
  for (let n = 0; n < issues.length; n += 10)
    attachments.push({
      ...like.attachment,
      id: `att-big-${n}`,
      issueId: (issues[n] as Rec).id,
      title: `Change ${n}`,
      url: `https://example.test/code/pull/${n}`,
    });

  return {
    organization: base.organization,
    users,
    teams,
    memberships,
    states,
    labels,
    cycles,
    projects,
    milestones,
    projectUpdates,
    initiatives: [],
    initiativeUpdates: [],
    initiativeProjects: [],
    documents,
    issues,
    relations,
    comments,
    attachments,
    views: [],
    templates: [],
    files,
  };
}
