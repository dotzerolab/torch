# Cycles: the REST contract

The cycles of a team: list them, read one with the numbers for its charts, rename it, complete it early. Read
[issues](issues.md) first for the conventions every call shares (paths under `/api/w/:workspaceId`, JSON bodies, UUIDs,
`Origin` on writes). How cycles are planned, started, closed and rolled over is in [cycles](../cycles.md). Everything is
checked against the caller's permissions, see [permissions](../permissions.md).

## Rules in short

- A cycle belongs to **one team**. Whoever can see the team **reads** its cycles; **renaming and completing** are for
  anybody who sees the team but a guest (403 for a guest). A person who cannot see the team gets 404 on everything, **the
  same body** as for an id that does not exist or belongs to another workspace.
- Cycles are created, started and closed by the scheduler. There is no call to create one and none to delete one.
- Cycles are not part of `/api/v1`: a service token is refused (401) on every call below.
- Nothing is cached: every answer is `Cache-Control: no-store`.

## Calls

| Call                                | What it does                                                                                                               |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /teams/:teamId/cycles`         | The cycles of the team, oldest first. `?state=active\|upcoming\|completed` narrows the list (400 for another value). The completed ones are the latest 200. Answers `{ cycles }`. |
| `GET /cycles/:cycleId`              | One cycle and its numbers for the charts. Answers `{ cycle, stats }`.                                                      |
| `PATCH /cycles/:cycleId`            | Rename `{ name }`: 1 to 80 characters after trimming, a blank name is 400. Unknown fields are 400. Answers `{ txid }`.      |
| `POST /cycles/:cycleId/complete`    | End the running cycle now. Answers `{ txid }`. Takes an `Idempotency-Key`.                                                 |

### The cycle

```json
{
  "id": "…",
  "teamId": "…",
  "number": 12,
  "name": null,
  "startsAt": "2027-03-22T23:00:00.000Z",
  "endsAt": "2027-03-29T22:00:00.000Z",
  "startedAt": "2027-03-22T23:00:00.000Z",
  "completedAt": null,
  "state": "active"
}
```

`state` is `completed` when `completedAt` is set, `active` when the cycle has started and is not completed, `upcoming`
otherwise. Instants are UTC; the zone a cycle was planned in is not part of the answer.

### The numbers for the charts (`stats`)

```json
{
  "cycleId": "…",
  "unit": "points",
  "days": [{ "day": "2027-03-23", "scope": 18, "completed": 5, "scopeCount": 6, "completedCount": 2 }],
  "summary": { "scopeAtStart": 5, "added": 2, "removed": 1, "completed": 2, "rolledOverIn": 0, "rolledOverOut": 0, "remaining": 4 },
  "byState": [{ "stateType": "started", "count": 3, "points": 8 }]
}
```

- `days` has one entry for every local day that has ended, in the zone the cycle was planned in, plus today while the cycle
  runs. A recorded day never changes, so the series of a completed cycle is the same whatever happens to its issues later.
  `scope` and `completed` are in `unit`: `points` when any issue of the cycle has an estimate, else `count`. The two counts
  are always there.
- Archived and canceled issues are not in the scope. An issue that leaves the cycle (moved, archived) is out of the days
  recorded after it left.
- `summary` counts issues. `added` and `removed` are changes by people after the cycle started; `rolledOverIn` and
  `rolledOverOut` are the issues the scheduler moved at the changeover.
- `byState` counts the issues that are in the cycle now (archived ones left out), by workflow state type.

### Completing a cycle early

The running cycle ends at this instant, its unfinished issues (backlog, unstarted, started, triage; not completed,
canceled or archived) move to the next cycle, and the next cycle starts at the same instant and keeps its own end. The
cycles after it are kept; the scheduler tops up the upcoming ones. The call is written to the audit log (`cycle.completed_early`).

- 409 `cycle_not_active` when the cycle has not started or is already completed. The second of two calls gets it, and so
  does a call that lost the race to the scheduler: nothing is written twice.
- With an `Idempotency-Key`, the same request again answers the first answer (with `Idempotent-Replayed: true`) and
  writes nothing; the same key with another cycle is 422 `idempotency_key_reused`. A key is 1 to 128 visible characters.
- A cycle whose end has already passed is closed as it is: completing never makes a cycle last longer.

## Refusals

`{ "error": "...", "message": "..." }`:

| Status | `error`                  | When                                                                  |
| ------ | ------------------------ | --------------------------------------------------------------------- |
| 400    | `invalid_input`          | A bad body, a blank name, an unknown `state`, a bad `Idempotency-Key`. |
| 401    | `unauthenticated`        | No session, or a token.                                               |
| 403    | `forbidden`              | A guest renaming or completing.                                       |
| 404    | `not_found`              | A cycle or team the person cannot see, one that does not exist, another workspace. |
| 409    | `cycle_not_active`       | Completing a cycle that is not running.                               |
| 409    | `team_moving`            | Completing a cycle of a team that is being moved in from another tool. |
| 422    | `idempotency_key_reused` | The key belongs to another request.                                   |
