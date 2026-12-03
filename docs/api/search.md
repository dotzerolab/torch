# Search: the REST contract

Find issues by their words. Read [issues](issues.md) first for the conventions every call shares (paths under
`/api/w/:workspaceId`, UUIDs, the error body). Everything is checked against the caller's permissions, see
[permissions](../permissions.md).

## Rules in short

- Search covers **issues** only: the identifier (`ENG-12`), the title and the description.
- **Finding an issue is seeing it.** A person finds the issues of the teams they can see and nothing else: a private team
  they are not in stays closed to them (an owner or an admin included), a guest finds only the issues of their own
  teams, and no other workspace is ever searched. The answer is read in one transaction with the permission check, so a
  person removed from a team stops finding its issues on their very next request.
- `teamId` narrows the search to one team. A team the person cannot see answers 404 `not_found`, **the same body** as an
  id that does not exist.
- Archived issues are left out unless `includeArchived=true`; even then only the archived issues of the teams the person
  can see.
- Nothing is cached: every answer is `Cache-Control: no-store`.
- **One person searches at most 120 times a minute.** More is 429 `rate_limited` with a `Retry-After` header in
  seconds. A search the database cannot finish in 2 seconds is cancelled and answers 503 `search_timeout`; the next
  request is served as usual.

## Call

`GET /api/w/:workspaceId/search?q=&teamId=&includeArchived=&limit=`

| Parameter         | Meaning                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `q`               | Required. The text to find, 2 to 200 characters after trimming. A longer query is 400 and never reaches the database. |
| `teamId`          | Optional. Only this team.                                                                            |
| `includeArchived` | Optional. `true` or `false` (default `false`).                                                        |
| `limit`           | Optional. An integer from 1 to 50 (default 20).                                                      |

An unknown parameter, or a value outside these, is 400 `invalid_input`.

Answers `{ hits }`, best first:

```json
{
  "hits": [
    {
      "kind": "issue",
      "id": "…",
      "teamId": "…",
      "identifier": "ENG-12",
      "title": "Zebrafish plan",
      "priority": 0,
      "archived": false,
      "state": { "name": "Backlog", "type": "backlog", "color": "#94a3b8" },
      "match": "description",
      "snippet": { "text": "quokka migration notes", "marks": [[0, 6]] },
      "updatedAt": "2026-01-03T09:30:00.000Z"
    }
  ]
}
```

- `match` says where the hit was found: `identifier`, `title` or `description`.
- `snippet` is set only when the hit was found in the description. It is **data, not markup**: `text` is plain text and
  `marks` are `[start, end)` offsets in UTF-16 code units of `text`. Draw it as text with the marked ranges highlighted;
  never insert it as HTML.
- A hit carries no description, no email and nothing else of the issue. Read the issue itself for the rest.

## What is searched, and in which order

- **Words** match as whole words and as the start of a word: `zebra` finds `Zebrafish`. The title weighs more than the
  description.
- **A piece of the title** matches too (`brafi`), from 3 characters.
- **A typo of the title** matches from 4 letters or digits (`zebrafich`). It ranks below every other match, so it is
  looked for only when the other matches do not fill the page.
- **An identifier** (`ENG-12`) finds that issue first. A bare number (`12`) finds that number inside the team when
  `teamId` is given, and is an ordinary word otherwise.
- Order: the exact identifier, then the hits that match in the title, then the rank of the text, then the most recently
  changed. Text that holds no letters or digits (only punctuation or emoji) finds nothing, without an error.
- **A broad query reads the text of at most 200 matches.** The search takes the best 200 matches by identifier, then
  title, then most recent change, and only those are ranked by their text and cut to `limit`. With 200 matches or fewer
  nothing changes; past that, the identifier and title hits are always among the 200, and a hit that matches in the
  description alone competes by recency. A query that is more specific narrows the matches.
- A snippet is cut from the first 20,000 characters of a description. A word further in still finds the issue
  (`match: "description"`), with `snippet: null`.

## Errors

| Status | `error`          | When                                                          |
| ------ | ---------------- | ------------------------------------------------------------- |
| 400    | `invalid_input`  | The query string is not valid (see the parameters above).     |
| 401    | `unauthenticated`| No session, or a session of another workspace.                |
| 404    | `not_found`      | A malformed workspace id, or a `teamId` the person cannot see or that does not exist. |
| 429    | `rate_limited`   | More than 120 searches in a minute (see `Retry-After`).       |
| 503    | `search_timeout` | The search ran longer than 2 seconds and was cancelled.       |

## People who can be mentioned

`GET /api/w/:workspaceId/teams/:teamId/mention-candidates`

The people the `@` menu of the editor offers in a team. Answers `{ members }`, sorted by name (case and accents aside), the
person who asks included:

```json
{
  "members": [
    { "id": "5f0b2c7e-3c1d-4d5a-8a62-0a1f6a9d7b10", "name": "Ada Example", "handle": "ada" }
  ]
}
```

- A candidate is an **active** member of the workspace who can **see the team** and whom the person who asks can see. So a
  public team offers every owner, admin and member and the guests who belong to it, a private team offers only the people
  in it (an owner or admin outside it is not offered), and a guest who asks is offered only the people who share a team
  with them. A deactivated person and anybody of another workspace are never offered.
- Each candidate is an `id`, a `name` and a `handle` and nothing else: never an email, a role or a time zone.
- A team the person cannot see answers 404 `not_found`, **the same body** as an id that does not exist or belongs to
  another workspace. The answer is read in one transaction with the permission check, so a person removed from a team
  stops being offered on the very next request.
- A mention is plain text, `@handle`, kept in the description or comment as typed; nothing else is stored and nothing is
  sent to the person (notifications come with the Inbox, which re-checks who can see the team when it sends).
- Nothing is cached: `Cache-Control: no-store`. One person asks at most 120 times a minute; more is 429 `rate_limited`
  with a `Retry-After` header in seconds.

| Status | `error`          | When                                                                           |
| ------ | ---------------- | ------------------------------------------------------------------------------ |
| 401    | `unauthenticated`| No session, or a session of another workspace.                                 |
| 404    | `not_found`      | A malformed id, or a team the person cannot see or that does not exist.        |
| 429    | `rate_limited`   | More than 120 requests in a minute (see `Retry-After`).                        |
