# Notifications: the REST contract

A notification is a line in a person's Inbox: a handoff they received, a mention, an assignment, a change to an issue they
follow. Read [issues](issues.md) first for the conventions every call shares (paths under `/api/w/:workspaceId`, JSON
bodies, UUIDs, the error body, `Origin` on writes). The rules of who sees what are in
[permissions](../permissions.md#notifications).

## Rules in short

- **Session only.** Every route needs the sign-in cookie. A service token is not a session: the answer is 401, and
  notifications are not part of the integrator API (`/api/v1`) or its event feed.
- **Your own, and only yours.** Every call is about the caller's notifications. No role reads another person's: an owner
  or an admin sees none of someone else's. Marking read or archiving takes ids and **ignores the ones that are not yours**
  without an error (the answer says how many changed), so an id cannot be probed.
- **Judged when read.** What a notification points to is looked up on every call. The issue is shown only while you can
  see its team, a handoff only while you may read it (a canceled one is gone). A notification whose subject you cannot see
  is **left out of the list and out of the count**, and comes back if you regain the access. Titles are never stored: a
  rename shows in the next list. A comment that was deleted is shown as `comment: null`, with the issue still there.
- **A kind you switched off for the app** is left out of the list and the count too (the notification is kept: switching
  it back on shows it again).
- **Who is notified.** Never the person who made the change; never a service account or a deactivated member. A mention or
  a followed issue reaches only a person who can see the issue's team. A handoff notifies its parties only, and only once
  it is released (after the 60-second undo window).
- Writes are limited to 60 a minute per person (429 `rate_limited` with `Retry-After`). No answer is cached
  (`Cache-Control: no-store`). Bodies are at most 16 KiB (413 above).

## Calls

| Call                                | What it does                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /notifications`                | Newest first. `unreadOnly=true`, `limit` (1 to 100, default 50), opaque `cursor`. `{ notifications, nextCursor }`. |
| `GET /notifications/count`          | How many unread ones you may be shown, at most 1000 (show "999+" when it is 1000). `{ count }`.     |
| `POST /notifications/read`          | `{ ids }` (1 to 200) or `{ all: true }`. Keeps the first read time. `{ updated }`.                    |
| `POST /notifications/archive`       | `{ ids }` (1 to 200). Hides them and marks them read. `{ updated }`.                                  |
| `GET /notification-preferences`     | Every kind with your choice, or its default. `{ preferences: [{ kind, inApp, email }] }`.             |
| `PUT /notification-preferences`     | `{ preferences: [{ kind, inApp, email }] }`: the listed kinds change, the others stay. An unknown or repeated kind is 400. |

A page never repeats or skips a notification: a page may hold fewer than `limit` rows only on the last page.

## A notification

```json
{
  "id": "…",
  "kind": "mention",
  "createdAt": "2026-12-11T10:00:00.000Z",
  "readAt": null,
  "actor": { "id": "…", "name": "…", "handle": "…" },
  "issue": { "id": "…", "identifier": "ENG-12", "title": "…" },
  "handoff": null,
  "comment": { "id": "…" },
  "state": null
}
```

- `kind` is one of `handoff_received`, `handoff_done`, `handoff_nudged`, `mention`, `assigned`, `subscribed_comment`,
  `subscribed_state`.
- `actor` is `null` for a change made by nobody (the system) and for a person you may not see (a guest sees only the people
  of their own teams).
- `issue` and `handoff` are `null` when the notification is not about one. `handoff` is `{ id, number, title }`.
- `state` is `{ id, name }` for `subscribed_state`: the state the issue moved to.

## Preferences and their defaults

| Kind                 | In the app | By email |
| -------------------- | ---------- | -------- |
| `handoff_received`   | on         | on       |
| `handoff_nudged`     | on         | on       |
| `handoff_done`       | on         | off      |
| `mention`            | on         | on       |
| `assigned`           | on         | on       |
| `subscribed_comment` | on         | off      |
| `subscribed_state`   | on         | off      |

The email choice is stored with the preference and takes effect when email delivery is on.
