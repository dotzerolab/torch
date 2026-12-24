// Issues, comments, labels and saved views: who may call each tool on what. `allowed` is written from the permission
// rules of the app (a public team is seen by everyone in the workspace who is not a guest, a private team by its members,
// a guest sees the teams they are in, a guest edits only what they made, a personal view is its owner's alone, another
// workspace is nobody's), never from running the tools.
import { expect } from 'vitest';
import type { McpWorld, PersonKey } from '../mcp-fixtures.ts';
import type { MatrixGroup, MatrixRow } from './types.ts';

const W1: readonly PersonKey[] = ['owner', 'admin', 'member', 'publicMember', 'guest', 'outsider'];
/** The members of the private team. */
const PRIVATE: readonly PersonKey[] = ['owner', 'member'];
const STRANGER: readonly PersonKey[] = ['stranger'];
const EVERYONE: readonly PersonKey[] = [...W1, 'stranger'];
/** The people who see the public team and may change any issue in it (a guest changes only their own). */
const EDITORS: readonly PersonKey[] = ['owner', 'admin', 'member', 'publicMember', 'outsider'];

type Items = {
  items: {
    id: string;
    ref?: string;
    name?: string;
    title?: string;
    team?: { key: string } | null;
  }[];
};
const itemsOf = (data: unknown) => (data as Items).items;
const idsOf = (data: unknown) => itemsOf(data).map((item) => item.id);

/** In a list: the ids in `visible` are there for the people in `who`, and for nobody else. */
function listsOnlyFor(
  who: readonly PersonKey[],
  id: (world: McpWorld) => string,
): NonNullable<MatrixRow['check']> {
  return (person, data, world) => {
    const present = idsOf(data).includes(id(world));
    expect(present, `${person} should${who.includes(person) ? '' : ' not'} see it listed`).toBe(
      who.includes(person),
    );
  };
}

/** Several lists checks in one. */
const all =
  (...checks: NonNullable<MatrixRow['check']>[]): NonNullable<MatrixRow['check']> =>
  (person, data, world) => {
    for (const check of checks) check(person, data, world);
  };

const row = (value: MatrixRow): MatrixRow => value;

export const ISSUES: MatrixGroup = {
  name: 'issues',
  tools: [
    'issue_search',
    'issue_get',
    'issue_create',
    'issue_update',
    'comment_add',
    'label_list',
    'view_list',
    'view_run',
  ],
  rows: [
    // ---- issue_get ----
    row({
      tool: 'issue_get',
      target: 'an issue of the public team',
      args: (w) => ({ ref: w.issues.public.id }),
      allowed: W1,
      check: (_person, data, w) => expect((data as { id: string }).id).toBe(w.issues.public.id),
    }),
    row({
      tool: 'issue_get',
      target: 'an issue of the private team, by id',
      args: (w) => ({ ref: w.issues.private.id }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'issue_get',
      target: 'an issue of the private team, by KEY-number',
      args: (w) => ({ ref: w.issues.ref.private }),
      // The other workspace has a team with the same key: the stranger reads their own issue of that number, or none.
      allowed: [...PRIVATE, 'stranger'],
      check: (person, data, w) =>
        expect((data as { title: string }).title).toBe(
          person === 'stranger' ? 'World other private issue' : w.issues.private.title,
        ),
    }),
    row({
      tool: 'issue_get',
      target: 'an issue of the other workspace, by id',
      args: (w) => ({ ref: w.issues.other.id }),
      allowed: STRANGER,
    }),
    row({
      tool: 'issue_get',
      target: 'an issue of the public team, by KEY-number (identifiers belong to a workspace)',
      args: (w) => ({ ref: w.issues.ref.public }),
      allowed: EVERYONE,
      check: (person, data, w) =>
        expect((data as { title: string }).title).toBe(
          person === 'stranger' ? w.issues.other.title : w.issues.public.title,
        ),
    }),

    // ---- issue_update (a guest sees the public issue and may not change it) ----
    row({
      tool: 'issue_update',
      target: 'an issue of the public team',
      args: (w) => ({ ref: w.issues.public.id, priority: 2 }),
      allowed: EDITORS,
      deniedFor: { guest: 'forbidden' },
    }),
    row({
      tool: 'issue_update',
      target: 'an issue of the private team',
      args: (w) => ({ ref: w.issues.private.id, priority: 2 }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'issue_update',
      target: 'an issue of the other workspace',
      args: (w) => ({ ref: w.issues.other.id, priority: 2 }),
      allowed: STRANGER,
    }),

    // ---- issue_create ----
    row({
      tool: 'issue_create',
      target: 'the public team',
      args: (w) => ({ team: w.teams.public.id, title: 'Matrix made in the public team' }),
      allowed: W1,
    }),
    row({
      tool: 'issue_create',
      target: 'the private team',
      args: (w) => ({ team: w.teams.private.id, title: 'Matrix made in the private team' }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'issue_create',
      target: 'a team of the other workspace',
      args: (w) => ({ team: w.teams.other.id, title: 'Matrix made in the other workspace' }),
      allowed: STRANGER,
    }),

    // ---- comment_add (a guest comments where they see) ----
    row({
      tool: 'comment_add',
      target: 'an issue of the public team',
      args: (w) => ({ ref: w.issues.public.id, body: 'Matrix comment' }),
      allowed: W1,
    }),
    row({
      tool: 'comment_add',
      target: 'an issue of the private team',
      args: (w) => ({ ref: w.issues.private.id, body: 'Matrix comment' }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'comment_add',
      target: 'an issue of the other workspace',
      args: (w) => ({ ref: w.issues.other.id, body: 'Matrix comment' }),
      allowed: STRANGER,
    }),

    // ---- issue_search: the call itself is open to all, what it lists is not ----
    row({
      tool: 'issue_search',
      target: 'text that names the private issue and the public one',
      args: () => ({ q: 'World', detail: true, limit: 100 }),
      allowed: EVERYONE,
      check: all(
        listsOnlyFor(PRIVATE, (w) => w.issues.private.id),
        listsOnlyFor(W1, (w) => w.issues.public.id),
        listsOnlyFor(STRANGER, (w) => w.issues.other.id),
      ),
    }),
    row({
      tool: 'issue_search',
      target: 'the private team by id',
      args: (w) => ({ team: w.teams.private.id }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'issue_search',
      target: 'a filter on the label of the private team',
      args: (w) => ({ filter: { label: [w.labels.private.id] }, includeArchived: true }),
      allowed: EVERYONE,
      // Nothing carries that label, and for the people outside the team no row of the team could come out anyway.
      check: (_person, data) => expect(itemsOf(data)).toEqual([]),
    }),

    // ---- label_list ----
    row({
      tool: 'label_list',
      target: 'every label the person can use',
      args: () => ({}),
      allowed: EVERYONE,
      check: all(
        listsOnlyFor(W1, (w) => w.labels.public.id),
        listsOnlyFor(PRIVATE, (w) => w.labels.private.id),
        listsOnlyFor(STRANGER, (w) => w.labels.other.id),
      ),
    }),
    row({
      tool: 'label_list',
      target: 'the private team',
      args: (w) => ({ team: w.teams.private.id }),
      allowed: PRIVATE,
    }),
    row({
      tool: 'label_list',
      target: 'a team of the other workspace',
      args: (w) => ({ team: w.teams.other.id }),
      allowed: STRANGER,
    }),

    // ---- view_list ----
    row({
      tool: 'view_list',
      target: 'every view the person can open',
      args: () => ({}),
      allowed: EVERYONE,
      check: all(
        // The shared view of the public team, and the one that filters on a private label (it lives in the public team).
        listsOnlyFor(W1, (w) => w.views.shared),
        listsOnlyFor(W1, (w) => w.views.filteredOnPrivate),
        // The shared view of the private team: its members only.
        listsOnlyFor(PRIVATE, (w) => w.views.sharedPrivate),
        // A personal view is its owner's alone: not even an owner or an admin lists it.
        listsOnlyFor(['member'], (w) => w.views.personal),
        listsOnlyFor(STRANGER, (w) => w.views.other),
      ),
    }),
    row({
      tool: 'view_list',
      target: 'the private team',
      args: (w) => ({ team: w.teams.private.id }),
      allowed: PRIVATE,
    }),

    // ---- view_run ----
    row({
      tool: 'view_run',
      target: 'a shared view of the public team',
      args: (w) => ({ view: w.views.shared, limit: 100 }),
      allowed: W1,
      check: (_person, data, w) => {
        expect(idsOf(data)).not.toContain(w.issues.private.id);
        expect(idsOf(data)).toContain(w.issues.public.id);
      },
    }),
    row({
      tool: 'view_run',
      target: 'a shared view of the private team',
      args: (w) => ({ view: w.views.sharedPrivate, limit: 100 }),
      allowed: PRIVATE,
      check: (_person, data, w) => expect(idsOf(data)).toContain(w.issues.private.id),
    }),
    row({
      tool: 'view_run',
      target: "another person's personal view",
      args: (w) => ({ view: w.views.personal }),
      allowed: ['member'],
    }),
    row({
      tool: 'view_run',
      target: 'a view filtered on the label of the private team',
      args: (w) => ({ view: w.views.filteredOnPrivate }),
      allowed: W1,
      check: (_person, data) => expect(itemsOf(data)).toEqual([]),
    }),
    row({
      tool: 'view_run',
      target: 'a view of the other workspace',
      args: (w) => ({ view: w.views.other }),
      allowed: STRANGER,
    }),
  ],
};
