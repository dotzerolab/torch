# Projects, milestones, updates and initiatives: the REST contract

A project is work that spans one or more teams: a name, dates, a lead, people, milestones, status updates with a health, and
documents. An initiative groups projects. Read [issues](issues.md) first for the conventions every call shares (paths under
`/api/w/:workspaceId`, JSON bodies, UUIDs, `txid`, the error body, `Origin` on writes). Everything is checked against the
caller's permissions, see [permissions](../permissions.md). These calls are for a signed-in person; a service token is not
accepted on them and `/api/v1` does not change.

## Rules in short

- **A project is seen through its teams.** A person sees a project when they see at least one of its teams. A project that
  only teams they cannot see belong to does not exist for them: **404 on every call**, for the project, its milestones,
  updates and documents, and it is in no list, count, progress number or initiative total. A guest sees the projects of the
  teams they are in.
- **What a reader gets is what they may see.** `teamIds` lists only the teams of the project the caller sees; `progress`
  counts only the issues of those teams; a lead, member or update author a guest shares no team with is left out.
  `canEdit` says whether the caller may change the project.
- **Changing a project** (its fields, milestones, members, teams, archive state, posting and editing updates) needs a person
  who is not a guest **and sees every team of the project**: someone who reads it through only some of its teams gets 403. A
  new project needs at least one team and the caller must see all of its teams (404 for a team they cannot see, 403 for a
  guest). Deleting an update is for its author, or an owner or admin who sees the project; editing is for the author only.
- **Lead and members** are active people who are not guests and who see a team of the project (422 `invalid_reference`
  otherwise, checked when they are set). The lead is never listed twice.
- **A team** cannot be removed while it still has issues or documents in the project (409 `team_in_use`, with the counts in
  `details`, archived ones included), nor when it is the last one (422 `invalid_input`, `details.reason: "last_team"`).
- **A milestone** belongs to one project. Deleting it clears the milestone of its issues and leaves them in the project.
  A date outside the project's dates is allowed.
- **Health.** `project.health` and `healthAt` are always those of the newest update that is not deleted, or null when there
  is none. A deleted update stays in the list with a blank body.
- **Initiatives** are for everybody but a guest (403). Owners and admins create them and change any of them; its owner changes
  that one. Linking a project needs to see it (404 otherwise). The projects and the totals of an initiative cover only the
  projects the caller sees (archived ones are left out); replacing the list of projects changes only that part of it, links
  to projects the caller cannot see stay.
- **One person writes at most 60 times a minute** across these calls and the other project and initiative calls (reads are not
  counted). More is 429 `rate_limited` with a `Retry-After` header in seconds. Every write takes an `Idempotency-Key`
  header (1 to 128 visible characters): the same person, key and request get the stored answer again.

## Projects

| Call | What it does |
| ---- | ------------ |
| `GET /projects` | The projects the caller sees, newest first, without their content. `?status=`, `?leadId=`, `?teamId=` (404 for a team the caller cannot see), `?text=` (part of the name), `?includeArchived=true`, `?limit=` (1 to 200, default 100), `?cursor=`. Answers `{ projects, nextCursor }`. |
| `POST /projects` | Create `{ name, teamIds, icon?, summary?, content?, leadId?, memberIds?, status?, startDate?, targetDate? }`. Answers 201 `{ project, txid }`. |
| `GET /projects/:projectId` | One project with its `content`. Answers `{ project }`. |
| `PATCH /projects/:projectId` | Change any non-empty subset of `name`, `icon`, `summary`, `content`, `leadId`, `status`, `startDate`, `targetDate`. A target before the start is 400. Answers `{ txid }`. |
| `POST /projects/:projectId/archive`, `/unarchive` | Archive or unarchive. Doing either twice changes nothing. Answers `{ txid }`. |
| `PUT /projects/:projectId/teams/:teamId` | Add a team the caller sees. Answers `{ txid }`. |
| `DELETE /projects/:projectId/teams/:teamId` | Remove a team (409 `team_in_use`, 422 for the last one). Answers `{ txid }`. |
| `PUT /projects/:projectId/members` | Replace the people on the project `{ memberIds }`. Answers `{ txid }`. |

A project is `{ id, name, icon, summary, content?, leadId, status, startDate, targetDate, health, healthAt, createdBy,
createdAt, updatedAt, archivedAt, teamIds, memberIds, progress, canEdit }`. `status` is `backlog`, `planned`, `started`,
`paused`, `completed` or `canceled`; `health` is `on_track`, `at_risk`, `off_track` or null. `progress` is `{ issues, done,
points, donePoints }` over the project's issues in teams the caller sees, leaving out archived and canceled issues; an issue
without an estimate counts for no points.

## Milestones

| Call | What it does |
| ---- | ------------ |
| `GET /projects/:projectId/milestones` | The milestones in order, each with `issues` and `done` (issues of teams the caller sees). Answers `{ milestones }`. |
| `POST /projects/:projectId/milestones` | Add one at the end `{ name, description?, targetDate? }`. Name 1 to 120. Answers 201 `{ milestone, txid }`. |
| `PUT /projects/:projectId/milestones/order` | Put the listed milestones first, in order `{ milestoneIds }`; the others follow. An id of another project is 422. Answers `{ txid }`. |
| `PATCH /milestones/:milestoneId` | Change `name`, `description` or `targetDate`. Answers `{ txid }`. |
| `DELETE /milestones/:milestoneId` | Delete it. Answers `{ txid }`. |

## Updates

| Call | What it does |
| ---- | ------------ |
| `GET /projects/:projectId/updates` | Newest first, with deleted ones as blank tombstones. `?limit=` (1 to 100, default 50), `?cursor=`. Answers `{ updates, nextCursor }`. |
| `POST /projects/:projectId/updates` | Post `{ health, body }` (body up to 20,000 characters, may be empty). Answers 201 `{ update, txid }`. |
| `PATCH /project-updates/:updateId` | Change `health` or `body` of one's own update. `editedAt` is set when something changed. Answers `{ txid }`. |
| `DELETE /project-updates/:updateId` | Delete it (its text is removed). Doing it twice changes nothing. Answers `{ txid }`. |

## Documents of a project

`GET /projects/:projectId/documents` lists the documents attached to the project without their bodies, the most recently
edited first (`?includeArchived=true`). It answers `{ documents }` and holds **only the documents of teams the caller sees**:
a document keeps belonging to its team, so a person who sees the project through another team does not see it. Attach a
document when creating it, with `projectId` (see [documents](documents.md)); the document's team must be one of the project's
teams (422 `project_not_available` otherwise, also for an archived project).

## Initiatives

| Call | What it does |
| ---- | ------------ |
| `GET /initiatives` | The initiatives, newest first, each with `projectIds` (the ones the caller sees) and a `rollup`. `?includeArchived=true`. Answers `{ initiatives }`. |
| `POST /initiatives` | Create `{ name, description?, ownerId?, targetDate? }` (owners and admins). Answers 201 `{ initiative, txid }`. |
| `GET /initiatives/:initiativeId` | One initiative with `projects` (the projects the caller sees, as above, without content) and its `rollup`. Answers `{ initiative }`. |
| `PATCH /initiatives/:initiativeId` | Change `name`, `description`, `ownerId` (a person who is not a guest) or `targetDate`. Answers `{ txid }`. |
| `PUT /initiatives/:initiativeId/projects` | Replace the projects `{ projectIds }`. Answers `{ txid }`. |
| `POST /initiatives/:initiativeId/archive`, `/unarchive` | Archive or unarchive. Answers `{ txid }`. |

`rollup` is `{ projectCount, statusCounts, averageProgress }` over the projects the caller sees that are not archived:
`statusCounts` has one count per project status, and `averageProgress` is the mean, from 0 to 1, of each project's share of
issues done (a project with no issues counts 1 when it is completed and 0 otherwise).

## Refusals

`{ error, message, details? }` as everywhere: 400 `invalid_input`, 401 `unauthenticated`, 403 `forbidden` (a guest, or a person
who sees only some teams of a project, on a change), 404 `not_found` (also for a project the caller cannot see), 409
`team_in_use`, 413, 422 `invalid_reference` (a lead, member or owner who cannot be one), `idempotency_key_reused` and
`project_not_available`, 429 `rate_limited`.

## Events

A change writes `project.created`, `project.updated`, `project.status_changed` or `project.update_posted` to the event log. They
carry ids, the names of the fields that changed and, for status, lead, dates and health, the value before and after; never a
name, a text or a document. They are not part of `/api/v1` and no notification is made from them yet.
