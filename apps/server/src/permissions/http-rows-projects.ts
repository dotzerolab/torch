// The hand-written HTTP rows of the permission matrix for projects, milestones, project updates and initiatives: one `http(...)` row per endpoint case of
// `test/endpoints-projects.ts`, spread into `HTTP_ROWS` in `matrix.test.ts`. Statuses are in the order owner, admin, member, guest.
//
// The three projects: a public one (everyone is in its team: all roles read, a guest cannot change it), one of the private
// team only (the owner and the member are in it: the admin and the guest get 404 on every route), and a mixed one (the public
// team with the owner only, and the private team: the admin reads it through the first and gets 403 on a change, the guest
// sees neither team and gets 404).
import { type HttpRow, http } from './http-row.ts';

const rows = (
  label: string,
  status: {
    see: [number, number, number, number];
    edit: [number, number, number, number];
    create: [number, number, number, number];
  },
): HttpRow[] => [
  http(`projects: get (${label})`, ...status.see),
  http(`projects: update (${label})`, ...status.edit),
  http(`projects: archive (${label})`, ...status.edit),
  http(`projects: unarchive (${label})`, ...status.edit),
  http(`projects: set members (${label})`, ...status.edit),
  http(`milestones: list (${label})`, ...status.see),
  http(`milestones: create (${label})`, ...status.create),
  http(`milestones: reorder (${label})`, ...status.edit),
  http(`project updates: list (${label})`, ...status.see),
  http(`project updates: post (${label})`, ...status.create),
  http(`project documents: list (${label})`, ...status.see),
];

export const PROJECT_HTTP_ROWS: HttpRow[] = [
  http('projects: list', 200, 200, 200, 200),
  http('projects: create (public team)', 201, 201, 201, 403),
  http('projects: create (private team)', 201, 404, 201, 404),

  ...rows('public project', {
    see: [200, 200, 200, 200],
    edit: [200, 200, 200, 403],
    create: [201, 201, 201, 403],
  }),
  ...rows('private-only project', {
    see: [200, 404, 200, 404],
    edit: [200, 404, 200, 404],
    create: [201, 404, 201, 404],
  }),
  ...rows('mixed project', {
    see: [200, 200, 200, 404],
    edit: [200, 403, 200, 404],
    create: [201, 403, 201, 404],
  }),

  // The team that is added is one the guest does not see: they get 404 for it before they get 403 for the project.
  http('projects: add team (public project)', 200, 200, 200, 404),
  http('projects: add team (private-only project)', 200, 404, 200, 404),
  http('projects: add team (mixed project)', 200, 403, 200, 404),
  http('projects: remove team (mixed project)', 200, 403, 200, 404),
  http('milestones: update', 200, 200, 200, 403),
  http('milestones: delete', 200, 200, 200, 403),
  http("project updates: edit other's", 403, 403, 403, 403),
  http('project updates: edit own', 200, 200, 200, 403),
  http("project updates: delete other's", 200, 200, 403, 403),
  http('project updates: delete own', 200, 200, 200, 200),

  http('initiatives: list', 200, 200, 200, 403),
  http('initiatives: create', 201, 201, 403, 403),
  http('initiatives: get', 200, 200, 200, 403),
  http('initiatives: update', 200, 200, 403, 403),
  http('initiatives: set projects', 200, 200, 403, 403),
  http('initiatives: archive', 200, 200, 403, 403),
  http('initiatives: unarchive', 200, 200, 403, 403),
];
