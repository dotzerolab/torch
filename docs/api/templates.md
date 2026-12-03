# Issue templates: the REST contract

A team's issue templates: a name and the fields a new issue of that team starts with. Read [issues](issues.md) first for
the conventions every call shares (paths under `/api/w/:workspaceId`, JSON bodies, UUIDs, the error body, `Origin` on
writes). Everything is checked against the caller's permissions, see [permissions](../permissions.md).

## Rules in short

- A template belongs to **one team** and never moves. Whoever can see the team **uses** its templates, a guest in the
  team included; only an **owner or admin who can see the team** creates, edits and deletes them. A member or guest who
  sees the team gets 403 on a write; a person who cannot see the team (a private team they are not in, an owner or admin
  included) gets 404 on everything, **the same body** as for an id that does not exist or belongs to another workspace.
- Templates are read over REST and held in memory by the page; nothing is synced to the device.
- A team keeps **at most 50** templates: the 51st is 409 `template_limit`.
- A template holds ids and plain values, never a copy of a label or a person. Every id is checked when the template is
  saved, in the same transaction: the state belongs to the team and is not archived, the labels are the team's or the
  workspace's and not archived or a group, the assignee is an active member who can see the team. A refusal is 400
  `invalid_input` with `details.field` naming the field (`fields.stateId`, `fields.labelIds`, `fields.assigneeId`) and
  nothing about what the id points at. An id that was valid and later stops being (a state archived, a person who
  left) stays in the template; whoever uses it fills what is still there.
- A person who cannot see the assignee of a template (a guest who shares no team with them) receives the template
  **without** `assigneeId`.
- A body is at most 512 KiB, the limit of an issue (413 past it): a description of 100,000 characters can be 400 KB. **One person writes at most 60 times a minute** (create, edit and delete
  together, the same budget as saved views and comments; reads are not counted). More is 429 `rate_limited` with a
  `Retry-After` header in seconds.
- Nothing is cached: every answer is `Cache-Control: no-store`.

## Calls

| Call                              | What it does                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /templates`                  | The templates of every team the person can see, by name. `?teamId=` narrows to one team (a team the person cannot see is 404). Answers `{ templates }`. |
| `POST /templates`                 | Create `{ name, teamId, fields }`. Answers 201 `{ template }`.                                      |
| `PATCH /templates/:templateId`    | Change `{ name?, fields? }` (at least one). `fields` replaces the old fields as a whole. Answers `{ template }`. `teamId` is refused: the body is strict. |
| `DELETE /templates/:templateId`   | Delete the template. Answers `{ id }`. A template is deleted, not archived.                          |

### The template

```json
{
  "id": "…",
  "teamId": "…",
  "name": "Bug report",
  "fields": {
    "title": "Crash on save",
    "description": "## Steps\n- [ ] \n\n## Expected",
    "stateId": "…",
    "priority": 2,
    "estimate": 3,
    "assigneeId": "…",
    "labelIds": ["…"],
    "dueInDays": 7
  },
  "createdAt": "2026-01-02T10:00:00.000Z",
  "updatedAt": "2026-01-03T09:30:00.000Z"
}
```

Every field is optional; `fields` may be empty.

| Field         | Rule                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------- |
| `name`        | 1 to 80 characters, trimmed. Required.                                                                        |
| `title`       | 1 to 255 characters, trimmed. A prefill: a person who already typed a title keeps it.                         |
| `description` | Markdown, up to 100,000 characters.                                                                           |
| `stateId`     | A state of the team that is not archived.                                                                     |
| `priority`    | An integer from 0 (none) to 4 (low).                                                                          |
| `estimate`    | An integer from 0 to 64, or `null`.                                                                           |
| `assigneeId`  | An active member who can see the team, or `null`.                                                                 |
| `labelIds`    | Up to 50 labels the team's issues may carry, each once.                                                       |
| `dueInDays`   | An integer from 0 to 365: the due date is **that many days after the issue is created** (0 is the day of creation), so a template never goes out of date. |

An unknown field, or one outside these rules, is 400 `invalid_input`.

## Errors

| Status | `error`          | When                                                                                         |
| ------ | ---------------- | -------------------------------------------------------------------------------------------- |
| 400    | `invalid_input`  | The body is not valid, or a state, label or assignee cannot be used in the team (`details.field`). |
| 401    | `unauthenticated`| No session, or a session of another workspace.                                               |
| 403    | `forbidden`      | The person sees the team but may not write its templates.                                    |
| 404    | `not_found`      | A malformed id, or a template or team the person cannot see or that does not exist.          |
| 409    | `template_limit` | The team already keeps 50 templates.                                                         |
| 413    | `invalid_input`  | The body is larger than 512 KiB.                                                             |
| 429    | `rate_limited`   | More than 60 writes in a minute (see `Retry-After`).                                         |
