# Handoffs: the REST contract

A handoff is a text (Markdown), an optional one-line message, a project tag, a link to an issue and a place in a reply
thread, sent by one person to one or more people. Read [issues](issues.md) first for the conventions every call shares
(paths under `/api/w/:workspaceId`, JSON bodies, UUIDs, the error body, `Origin` on writes). The rules of who sees what are
in [permissions](../permissions.md#handoffs); the model is in [handoffs](../handoffs.md).

## Rules in short

- **Session only.** Every route needs the sign-in cookie. A service token is not a session: the answer is 401, and no
  handoff route, event or field exists in the integrator API (`/api/v1`) or its event feed.
- **Private to the parties.** Only the sender and the recipients read a handoff. An owner or an admin who is neither gets
  404 `not_found`, exactly like an id that does not exist. So does a recipient before the handoff is released, and after
  it is canceled.
- **60-second undo window.** A sent handoff is held for 60 seconds. Until then only its sender sees it, and `undo` takes
  it back (the handoff is deleted). Nothing is published, no event is written and nobody is notified before the window
  closes; after it, `undo` is 409 `already_released`.
- **Send needs an `Idempotency-Key`** (1 to 128 visible characters): without it the answer is 400
  `idempotency_key_required`. The same person, key and content get the first answer again (`Idempotent-Replayed: true`);
  the same key with other content is 422 `idempotency_key_reused`.
- **Recipients** are 1 to 50 active people of the workspace whom the sender can see and who can see the sender. A person
  who is missing, deactivated, a service account, the sender themselves, or not visible gets the same answer: 422
  `invalid_recipient`. A guest therefore sends to, and receives from, only the people who share a team with them, and
  sees only those co-recipients.
- **Limits:** title 200 characters, one line (line breaks and control characters become spaces); body 100,000;
  message 200, one line; project tag 1 to 64 of letters, digits, `.`, `_`, `-`. A NUL character is refused. Limits count
  characters, not bytes; a send body is at most 512 KiB, every other body 16 KiB (413 above).
- **One nudge per hour** per recipient per handoff, exactly 3,600 seconds apart is allowed.
- Writes are limited to 60 a minute per person (429 `rate_limited` with `Retry-After`).
- No answer is cached (`Cache-Control: no-store`).

## Calls

| Call                                | What it does                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `POST /handoffs`                    | Send. Body: `title`, `body`, `message?`, `recipientIds`, `project?`, `replyToId?`, `issueId?`. 201 `{ handoff }`. |
| `GET /handoffs/inbox`               | What was sent to me: released, not canceled, open only unless `includeClosed=true`. `{ handoffs, nextCursor }`. |
| `GET /handoffs/sent`                | What I sent, unreleased ones included (with `releaseAt`). Open only unless `includeClosed=true`.        |
| `GET /handoffs/:id`                 | One handoff. No side effect.                                                                           |
| `POST /handoffs/:id/take`           | Like `GET`, and moves my row from `new` to `downloaded` once. Never lowers a later step.                |
| `GET /handoffs/:id/thread`          | The reply thread, oldest first, only the messages I am a party to. `{ handoffs }`.                      |
| `POST /handoffs/:id/status`         | `{ status }`: `downloaded`, `working` or `done`. A recipient sets their own. `{ recipient }`.           |
| `POST /handoffs/:id/nudge`          | `{ recipientId? }`. Sender only. `{ nudged, skipped }`; one named person too soon is 429 `nudge_too_soon`. |
| `POST /handoffs/:id/cancel`         | Sender only. The handoff leaves every inbox.                                                           |
| `POST /handoffs/:id/close`          | `{ recipientIds? }`. Sender only, quiet; the recipient may reopen. `{ closed }`.                        |
| `POST /handoffs/:id/undo`           | Sender only, inside the window. `{ id }`.                                                              |

Lists take `limit` (1 to 100, default 50) and an opaque `cursor`; a page never repeats or skips a handoff.

## Status

A recipient's step is `new`, `downloaded`, `working` or `done`. A move forward is allowed from any step (`new` straight to
`working`), the same status again changes nothing, and `done` to `working` is a reopen (it clears a close made by the
sender). Any other step back is 409 `invalid_transition`.

## What a reader sees

The sender sees every recipient's status, nudges and whether they can still be reached (`unreachable`). A recipient sees
the other recipients' names and their own row in full; the others' status and nudge fields are `null`. The linked issue
(`issue`) is `null` for a reader who cannot see its team, and the link to the handoff replied to (`replyToId`) is `null`
for a reader who is not a party to it.

## Errors

`not_found` 404 · `invalid_input` 400 · `idempotency_key_required` 400 · `idempotency_key_reused` 422 ·
`invalid_recipient` 422 · `attachments_unavailable` 422 (files are not part of a handoff yet) · `already_released` 409 ·
`not_released` 409 · `invalid_transition` 409 · `nudge_too_soon` 429 (`details.retryAfterSeconds`, `Retry-After`) ·
`rate_limited` 429.
