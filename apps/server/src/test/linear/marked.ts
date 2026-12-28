// The invented small world with a mark of its own on every text of every object, so a test can read an answer and say
// which objects of the source are in it. Beside each mark: what kind of object carries it, and where that object lives
// in the source (which teams, or the whole workspace, or one person, or nowhere it may ever be imported from).
import type { LinearWorld, Rec } from './fixtures.ts';
import { smallWorld } from './fixtures.ts';

export type SourceTeam = 'eng' | 'ops' | 'lab' | 'old' | 'long';

/**
 * Who reads the object in the source. A list of teams: whoever sees one of them. `workspace`: every member of the
 * source who is not a guest. `everyone`: every member, guests included. `personal`: its owner alone. `never`: an object
 * nobody may find here (private initiative, personal document).
 */
export type Home = SourceTeam[] | 'workspace' | 'everyone' | 'personal' | 'never';

export type Mark = { token: string; kind: string; externalId: string; home: Home };

/** A mark: letters only (one word for the search), the same length for all, never a part of another one. */
const tokenOf = (n: number): string => {
  let rest = n;
  let letters = '';
  for (let i = 0; i < 3; i++) {
    letters = String.fromCharCode(97 + (rest % 26)) + letters;
    rest = Math.floor(rest / 26);
  }
  return `zq${letters}qz`;
};

export const MARK = /zq[a-z]{3}qz/g;

const idOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const teamOf = (teamId: unknown): SourceTeam => idOf(teamId).replace('team-', '') as SourceTeam;

export type MarkedWorld = {
  world: LinearWorld;
  marks: Mark[];
  /** The mark of one object, by its id in the source (a comment, an issue, a team ...). */
  markOf(externalId: string): string;
};

export function markedWorld(): MarkedWorld {
  const world = smallWorld();
  const marks: Mark[] = [];
  const byId = new Map<string, Mark>();

  /** Puts one mark on every one of these text fields of the record that holds a text. */
  const mark = (kind: string, record: Rec, home: Home, fields: string[]) => {
    const token = tokenOf(marks.length);
    const entry = { token, kind, externalId: record.id, home };
    marks.push(entry);
    byId.set(record.id, entry);
    for (const field of fields) {
      const value = record[field];
      if (typeof value === 'string') record[field] = `${value} ${token}`;
      else if (value === null && field === 'name') record[field] = `Unnamed ${token}`;
    }
  };

  // ---- a guest of the source who has a full account here (the report must say what they will see)
  const [first] = world.users;
  if (!first) throw new Error('the world has no people');
  world.users.push({
    ...first,
    id: 'usr-gus',
    name: 'Gus Tanaka',
    displayName: 'gus',
    email: 'gus.tanaka@example.test',
    admin: false,
    owner: false,
    guest: true,
  });
  world.memberships.push({
    id: 'mem-eng-gus',
    archivedAt: null,
    userId: 'usr-gus',
    teamId: 'team-eng',
    owner: false,
    createdAt: first.createdAt,
    updatedAt: first.updatedAt,
  });

  // ---- a file in each place that is not public, so the files door has something to refuse
  const privateFiles = (record: Rec, field: string) => {
    record[field] = `${idOf(record[field])}\n\n![picture](FILES://pixel.png)`;
  };
  for (const issue of world.issues)
    if (['iss-ops-1', 'iss-lab-1', 'iss-old-1'].includes(issue.id))
      privateFiles(issue, 'description');
  for (const project of world.projects)
    if (project.id === 'prj-harbor') privateFiles(project, 'content');
  for (const document of world.documents)
    if (document.id === 'doc-ops') privateFiles(document, 'content');

  for (const t of world.teams) mark('team', t, [teamOf(t.id)], ['name', 'displayName']);
  for (const s of world.states) mark('state', s, [teamOf(s.teamId)], ['name']);
  for (const l of world.labels)
    mark('label', l, l.teamId ? [teamOf(l.teamId)] : 'everyone', ['name']);
  for (const c of world.cycles) mark('cycle', c, [teamOf(c.teamId)], ['name']);

  const projectHomes = new Map<string, SourceTeam[]>();
  for (const p of world.projects) {
    const teams = (p.teamIds as string[]).map(teamOf);
    projectHomes.set(p.id, teams);
    mark('project', p, teams, ['name', 'description', 'content']);
  }
  const projectHome = (id: unknown): SourceTeam[] => projectHomes.get(idOf(id)) ?? [];
  for (const m of world.milestones)
    mark('milestone', m, projectHome(m.projectId), ['name', 'description']);
  for (const u of world.projectUpdates)
    mark('project_update', u, projectHome(u.projectId), ['body']);

  const initiativeHomes = new Map<string, Home>();
  for (const i of world.initiatives) {
    const home: Home = i.visibility === 'public' ? 'workspace' : 'never';
    initiativeHomes.set(i.id, home);
    mark('initiative', i, home, ['name', 'description', 'content']);
  }
  for (const u of world.initiativeUpdates)
    mark('initiative_update', u, initiativeHomes.get(idOf(u.initiativeId)) ?? 'never', ['body']);

  const issueHomes = new Map<string, SourceTeam[]>();
  for (const i of world.issues) {
    issueHomes.set(i.id, [teamOf(i.teamId)]);
    mark('issue', i, [teamOf(i.teamId)], ['title', 'description']);
  }

  const documentHomes = new Map<string, Home>();
  for (const d of world.documents) {
    const home: Home = d.personalUserId
      ? 'never'
      : d.teamId
        ? [teamOf(d.teamId)]
        : d.projectId
          ? projectHome(d.projectId)
          : d.issueId
            ? (issueHomes.get(idOf(d.issueId)) ?? [])
            : 'workspace';
    documentHomes.set(d.id, home);
    mark('document', d, home, ['title', 'content']);
  }

  const commentHome = (c: Rec): Home => {
    const content = (c.documentContent ?? {}) as { documentId?: string; issueId?: string };
    if (c.issueId || content.issueId)
      return issueHomes.get(idOf(c.issueId ?? content.issueId)) ?? [];
    if (content.documentId) return documentHomes.get(content.documentId) ?? 'never';
    if (c.projectId) return projectHome(c.projectId);
    if (c.projectUpdateId)
      return projectHome(
        world.projectUpdates.find((u) => u.id === c.projectUpdateId)?.projectId ?? '',
      );
    if (c.initiativeId) return initiativeHomes.get(idOf(c.initiativeId)) ?? 'never';
    if (c.initiativeUpdateId) {
      const update = world.initiativeUpdates.find((u) => u.id === c.initiativeUpdateId);
      return initiativeHomes.get(idOf(update?.initiativeId)) ?? 'never';
    }
    throw new Error(`comment ${c.id} hangs on nothing the test knows`);
  };
  for (const c of world.comments) mark('comment', c, commentHome(c), ['body']);

  for (const a of world.attachments)
    mark('link', a, issueHomes.get(idOf(a.issueId)) ?? [], ['title']);
  for (const v of world.views)
    mark('view', v, v.shared === false ? 'personal' : v.teamId ? [teamOf(v.teamId)] : 'workspace', [
      'name',
    ]);
  for (const t of world.templates) {
    mark('template', t, t.teamId ? [teamOf(t.teamId)] : 'workspace', ['name', 'content']);
    const data = t.templateData as { title: string };
    t.templateData = { title: `${data.title} ${byId.get(t.id)?.token}` };
  }

  return {
    world,
    marks,
    markOf(externalId) {
      const found = byId.get(externalId);
      if (!found) throw new Error(`no mark for ${externalId}`);
      return found.token;
    },
  };
}
