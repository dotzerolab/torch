# Triage: the REST contract

A team can keep a triage queue. With triage on (a setting of the team, see [permissions](../permissions.md)), the issues that
outsiders create wait in the team's triage state until somebody who works the queue decides what happens to them. Read
[issues](issues.md) first for the conventions every call shares (paths under `/api/w/:workspaceId`, JSON bodies, UUIDs,
`txid`, the error body, `Origin` on writes).

## Rules in short

- **Where a new issue starts.** With triage on, a new issue made by a guest or through a service token starts in the
  team's first open (not archived) state of type `triage`. A service token may name a `stateId` instead; a guest's
  `stateId` is ignored (no error, whatever the id is). Everyone else, a team with triage off and a team that has no open
  triage state start in the first backlog state (else the first unstarted one), as before. The create answer has the same
  shape either way; only `stateId` differs.
- **A guest is locked in.** On a team with triage on, a guest cannot move an issue out of a triage-type state, their own
  issue included: an update that names another `stateId` is refused with 403 `triage_locked` and nothing is written (the
  other fields of the same update are not applied either). Naming the state the issue is already in is not a move.
  Editing anything else on the issue is unchanged. A member, an admin or an owner decides where the issue goes (accept,
  decline, duplicate, or an ordinary edit). Service tokens are not locked, and the lock follows the team's switch: with
  triage off a guest moves their issue as before.
- **Who works the queue.** Anybody who sees the team except a guest: owners, admins and members. A guest is refused with
  403 `forbidden`, an issue of a team the caller cannot see is 404 `not_found`.
- **Each action needs an issue that is in a triage-type state right now.** Any other state is 409 `not_in_triage`; so is
  the second of two people who act on the same issue at once. An archived issue is 409 `issue_archived`.
- **One call is one transaction.** The change is made by the same code as an ordinary edit, so history, events and
  notifications name the person and the client that made it, exactly as for a state change, a comment or a relation.
  Nothing is left half done: a failure of the second step of a duplicate takes the first back too.
- Every action takes the optional header `Idempotency-Key` (1 to 128 visible characters). A retry with the same key and
  body answers the first answer again with the header `Idempotent-Replayed: true` and writes nothing; the same key with
  another body is 422 `idempotency_key_reused`.

## Calls

| Call                                | What it does                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `POST /issues/:issueId/triage`      | Work one issue of the queue, `{ action: 'accept' \| 'decline' \| 'duplicate', ... }` (below). Answers `{ txid }`. |
| `GET /triage/counts`                | How many issues wait in each queue the caller works. Answers `{ counts: [{ teamId, count }] }`. |

### Accept

`{ "action": "accept", "stateId"?, "assigneeId"? }` takes the issue out of triage. `stateId` is any open state of the
issue's team that is not a triage state; without it the issue goes to the team's first `unstarted` state, else its first
`backlog` state (409 `no_target_state` when it has neither). `assigneeId` is a member who can see the team (400
`invalid_assignee` otherwise). A `stateId` of another team, or of a triage state, is 400 `invalid_state`.

### Decline

`{ "action": "decline", "comment"? }` moves the issue to the team's first `canceled` state, and writes `comment` on it first
when given (at most 20,000 characters, trimmed, never empty). A team without a canceled state answers 409
`no_target_state` and nothing is written.

### Duplicate

`{ "action": "duplicate", "duplicateOfIssueId" }` relates the issue to the one it repeats (a `duplicate` relation, as
`POST /issues/:issueId/relations` makes) and moves it to the first `canceled` state. The other issue may be in any team the
caller can see; one the caller cannot see is 404 `not_found`, the issue itself is 422 `invalid_reference`
(`details.field` is `duplicateOfIssueId`). A relation that already exists is not an error, so a retry after a failure
finishes the job. A team without a canceled state answers 409 `no_target_state` before anything is written.

### Counts

`GET /triage/counts` lists every team that has triage on and that the caller can work (a guest can work none), with the
number of issues in a triage-type state that are not archived. A team with an empty queue is listed with `count: 0`. The
answer for a guest is `{ "counts": [] }`, not a refusal. Teams the caller cannot see are never listed.

## Errors

| Status | `error`            | When                                                                             |
| ------ | ------------------ | -------------------------------------------------------------------------------- |
| 400    | `invalid_input`    | The body is not one of the three shapes above, has an unknown field, or the key is malformed. |
| 400    | `invalid_state`    | `stateId` is not an open, non-triage state of the issue's team.                  |
| 400    | `invalid_assignee` | `assigneeId` is not a member who can see the team.                               |
| 401    | `unauthenticated`  | No session.                                                                      |
| 403    | `forbidden`        | The caller is a guest.                                                           |
| 403    | `triage_locked`    | An issue edit by a guest that moves an issue out of a triage state, on a team with triage on (`PATCH /issues/:issueId`, not a triage action). |
| 404    | `not_found`        | The issue (or the issue named as the original) does not exist or sits in a team the caller cannot see. |
| 409    | `not_in_triage`    | The issue is not in a triage-type state.                                         |
| 409    | `no_target_state`  | The team has no state to move the issue to (no canceled state, or no unstarted and no backlog state). |
| 409    | `issue_archived`   | The issue is archived.                                                           |
| 422    | `invalid_reference`| An issue cannot be the duplicate of itself.                                      |
| 422    | `idempotency_key_reused` | The key was used before with a different body.                             |
