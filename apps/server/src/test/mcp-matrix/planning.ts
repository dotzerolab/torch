// Projects, project updates, cycles and the notification list: who may call each tool on what. `allowed` is written from
// the permission rules of the app, never from running the tools: a project is seen through any one of its teams, and only
// a person who sees every team of it (and is not a guest) may post on it; a cycle is seen with its team (a public team is
// seen by everyone in the workspace who is not a guest, a private team by its members, a guest sees the teams they are
// in); a notification is its recipient's alone, whatever the role; another workspace is nobody's.
import { expect } from 'vitest';
import type { McpWorld, PersonKey } from '../mcp-fixtures.ts';
import type { MatrixGroup, MatrixRow } from './types.ts';

const W1: readonly PersonKey[] = ['owner', 'admin', 'member', 'publicMember', 'guest', 'outsider'];
/** The members of the private team. */
const PRIVATE: readonly PersonKey[] = ['owner', 'member'];
const STRANGER: readonly PersonKey[] = ['stranger'];
const EVERYONE: readonly PersonKey[] = [...W1, 'stranger'];
/** Not a guest, and seeing the public team (the people who may change what belongs to it alone). */
const EDITORS: readonly PersonKey[] = ['owner', 'admin', 'member', 'publicMember', 'outsider'];

type Item = { id: string };
const itemsOf = (data: unknown) => (data as { items: Item[] }).items;
const idsOf = (data: unknown) => itemsOf(data).map((item) => item.id);

/** In a list: the id is there for the people in `who`, and for nobody else. */
function listsOnlyFor(
  who: readonly PersonKey[],
  id: (world: McpWorld) => string,
): NonNullable<MatrixRow['check']> {
  return (person, data, world) => {
    expect(
      idsOf(data).includes(id(world)),
      `${person} should${who.includes(person) ? '' : ' not'} see it listed`,
    ).toBe(who.includes(person));
  };
}

const all =
  (...checks: NonNullable<MatrixRow['check']>[]): NonNullable<MatrixRow['check']> =>
  (person, data, world) => {
    for (const check of checks) check(person, data, world);
  };

/** What only the members of the private team may read: nothing of it appears in the answer to anybody else. */
function namesNothingOfThePrivateTeam(): NonNullable<MatrixRow['check']> {
  return (person, data, world) => {
    if (PRIVATE.includes(person)) return;
    const text = JSON.stringify(data);
    for (const secret of [
      world.teams.private.name,
      world.issues.private.title,
      world.issues.sharedPrivate.title,
      world.projects.private.name,
      world.cycles.private.name ?? '',
      `${world.teams.private.key}-${world.issues.sharedPrivate.number}`,
    ]) {
      expect(text, `${person} was told about "${secret}"`).not.toContain(secret);
    }
    // The team is named by its key in `teams`: the private one is not among them.
    for (const entry of (data as { teams?: { key: string }[] }).teams ?? []) {
      expect(entry.key, `${person}: the private team is named`).not.toBe(world.teams.private.key);
    }
  };
}

const row = (value: MatrixRow): MatrixRow => value;

export const PLANNING: MatrixGroup = {
  name: 'planning',
  tools: [
    'project_list',
    'project_get',
    'project_update_post',
    'cycle_list',
    'cycle_get',
    'inbox_list',
  ],
  rows: [
    // ---- project_list: the call is open to all, what it lists is not ----
    row({
      tool: 'project_list',
      target: 'every project the person can see',
      args: () => ({ limit: 100, detail: true }),
      allowed: EVERYONE,
      check: all(
        listsOnlyFor(W1, (w) => w.projects.public.id),
        listsOnlyFor(PRIVATE, (w) => w.projects.private.id),
        // Shared by the public and the private team: everybody who sees one of them sees it, once.
        listsOnlyFor(W1, (w) => w.projects.shared.id),
        listsOnlyFor(STRANGER, (w) => w.projects.other.id),
        (person, data, w) => {
          const mine = itemsOf(data).filter((item) => item.id === w.projects.shared.id);
          expect(mine.length, `${person}: the shared project is listed once`).toBeLessThanOrEqual(
            1,
          );
          if (!PRIVATE.includes(person)) {
            const text = JSON.stringify(data);
            expect(text, person).not.toContain(w.projects.private.name);
            expect(text, person).not.toContain(w.teams.private.name);
          }
        },
      ),
    }),
    row({
      tool: 'project_list',
      target: 'the private team by id',
      args: (w) => ({ team: w.teams.private.id }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'project_list',
      target: 'a team of the other workspace',
      args: (w) => ({ team: w.teams.other.id }),
      allowed: STRANGER,
    }),

    // ---- project_get ----
    row({
      tool: 'project_get',
      target: 'a project of the public team',
      args: (w) => ({ project: w.projects.public.id }),
      allowed: W1,
    }),
    row({
      tool: 'project_get',
      target: 'a project of the private team',
      args: (w) => ({ project: w.projects.private.id }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'project_get',
      target: 'a project of the public and the private team',
      args: (w) => ({ project: w.projects.shared.id }),
      allowed: W1,
      check: namesNothingOfThePrivateTeam(),
    }),
    row({
      tool: 'project_get',
      target: 'a project of the other workspace',
      args: (w) => ({ project: w.projects.other.id }),
      allowed: STRANGER,
    }),

    // ---- project_update_post: seeing is not enough, the person must see every team of the project ----
    row({
      tool: 'project_update_post',
      target: 'a project of the public team (a guest sees it and may not post)',
      args: (w) => ({ project: w.projects.public.id, health: 'on_track', body: 'Matrix update' }),
      allowed: EDITORS,
      deniedFor: { guest: 'forbidden' },
    }),
    row({
      tool: 'project_update_post',
      target: 'a project of the private team',
      args: (w) => ({ project: w.projects.private.id, health: 'on_track', body: 'Matrix update' }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'project_update_post',
      target: 'a project of the public and the private team (seen through one team: no posting)',
      args: (w) => ({ project: w.projects.shared.id, health: 'at_risk', body: 'Matrix update' }),
      allowed: PRIVATE,
      denied: 'forbidden',
      deniedFor: { stranger: 'not_found' },
    }),
    row({
      tool: 'project_update_post',
      target: 'a project of the other workspace',
      args: (w) => ({ project: w.projects.other.id, health: 'on_track', body: 'Matrix update' }),
      allowed: STRANGER,
    }),

    // ---- cycle_list ----
    row({
      tool: 'cycle_list',
      target: 'the public team',
      args: (w) => ({ team: w.teams.public.id, scope: 'all' }),
      allowed: W1,
      check: (_person, data, w) => expect(idsOf(data)).toEqual([w.cycles.public.id]),
    }),
    row({
      tool: 'cycle_list',
      target: 'the private team',
      args: (w) => ({ team: w.teams.private.id, scope: 'all' }),
      allowed: PRIVATE,
      check: (_person, data, w) => expect(idsOf(data)).toEqual([w.cycles.private.id]),
    }),
    row({
      tool: 'cycle_list',
      target: 'a team of the other workspace',
      args: (w) => ({ team: w.teams.other.id, scope: 'all' }),
      allowed: STRANGER,
    }),

    // ---- cycle_get ----
    row({
      tool: 'cycle_get',
      target: 'a cycle of the public team',
      args: (w) => ({ cycle: w.cycles.public.id }),
      allowed: W1,
    }),
    row({
      tool: 'cycle_get',
      target: 'a cycle of the private team',
      args: (w) => ({ cycle: w.cycles.private.id }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'cycle_get',
      target: 'a cycle of the other workspace',
      args: (w) => ({ cycle: w.cycles.other.id }),
      allowed: STRANGER,
    }),

    // ---- inbox_list: everybody gets an answer, and it is their own notifications, whatever their role ----
    row({
      tool: 'inbox_list',
      target: "the person's own notifications",
      args: () => ({ unreadOnly: false, limit: 100 }),
      allowed: EVERYONE,
      check: (person, data, w) => {
        const mine = new Set<string>([w.notifications[person]]);
        if (person === 'member') mine.add(w.notifications.memberRead);
        const got = idsOf(data);
        expect(
          new Set(got),
          `${person} should be told their own notifications and nobody else's`,
        ).toEqual(mine);
      },
    }),
  ],
};
