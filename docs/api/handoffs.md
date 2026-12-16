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
| `POST /handoffs`                    | Send. Body: `title`, `body`, `message?`, `recipientIds`, `project?`, `replyToId?`, `issueId?`, `attachmentIds?` (staged files, see Files). 201 `{ handoff }`. |
| `GET /handoffs/inbox`               | What was sent to me: released, not canceled, open only unless `includeClosed=true`. `{ handoffs, nextCursor }`. |
| `GET /handoffs/sent`                | What I sent, unreleased ones included (with `releaseAt`). Open only unless `includeClosed=true`.        |
| `GET /handoffs/:id`                 | One handoff. No side effect.                                                                           |
| `POST /handoffs/:id/take`           | Like `GET`, and moves my row from `new` to `downloaded` once. Never lowers a later step.                |
| `GET /handoffs/:id/thread`          | The reply thread, oldest first, only the messages I am a party to. `{ handoffs }`.                      |
| `POST /handoffs/:id/status`         | `{ status }`: `downloaded`, `working` or `done`. A recipient sets their own. `{ recipient }`.           |
| `POST /handoffs/:id/nudge`          | `{ recipientId? }`. Sender only. `{ nudged, skipped }`; one named person too soon is 429 `nudge_too_soon`. |
| `POST /handoffs/:id/cancel`         | Sender only. The handoff leaves every inbox.                                                           |
| `POST /handoffs/:id/close`          | `{ recipientIds? }`. Sender only, quiet; the recipient may reopen. `{ closed }`.                        |
| `POST /handoffs/:id/undo`           | Sender only, inside the window. `{ id }`. Its files go with it.                                         |

Lists take `limit` (1 to 100, default 50) and an opaque `cursor`; a page never repeats or skips a handoff.

## People and reports

Three read views, all session only (a service token is 401), `GET`, never cached, and without any handoff text: titles and
numbers only, never a body, a message or a file name.

| Call                       | What it answers                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /team`                | Who can receive a handoff: `{ people: [{ id, handle, name, activated }] }`, active people only (no service accounts). `activated` is true once the person has signed in. A guest gets only the people they can see, never an error. |
| `GET /team-load`           | Who has what: `{ people: [{ id, handle, name, open: [{ handoffId, number, title, sender, createdAt, status }] }] }`. `open` lists released, not canceled handoffs the person has not finished (`new`, `downloaded`, `working`), oldest first; a person with none has `open: []`, which is who is free. The title is shown to every member who is not a guest, whether or not they are a party. A guest gets 403 `forbidden`. |
| `GET /handoff-report`      | The report of a period: `{ report }`. A guest gets 403 `forbidden`.                                        |

`/team` and `/team-load` take no query. `/handoff-report` takes one range:

- `period=last_week` (the default) or `period=this_week`: Monday 00:00 to the next Monday 00:00 **in the caller's own time
  zone** (the one of their profile), so a week is 167 or 169 hours across a clock change;
- `period=days&days=N`: the last N days (1 to 366), from the same local time N days ago up to now;
- `from=YYYY-MM-DD&until=YYYY-MM-DD`: local dates, `until` included, at most 366 days, `from` not after `until`.

Anything else (an unknown parameter, a repeated one, a mix of the forms, a bad date or number) is 400 `invalid_input`.

The report is `{ period: { from, until }, totals, perPerson, perProject, toLookAt, closed, sent }`; `until` is where the
range ends, not included. A handoff is counted once, in the period it was **released**; a finish is counted in the period
its `done_at` falls in, so a handoff sent last week and finished this week is in `sent` last week and in `done` this week.

- `totals`: `sent` (released in the period, not canceled since), `recipientsReached` (their recipient rows), `done`
  (recipient rows finished in the period, a close by the sender included), `closedBySender` (the part of `done` the sender
  closed), `open` (recipient rows of the handoffs sent in the period that are not done now) and `canceled` (handoffs
  canceled in the period).
- `perPerson`: for each recipient, `received`, `done` and `open`. `perProject`: the same per project tag, handoffs with no
  tag in one row with `project: null`.
- `toLookAt`: a picture of now, not of the period. Each open recipient row appears once, with its strongest reason: `nudged`
  (nudged 3 times or more), `stuck` (`working` with no change for 3 days) or `old` (released 7 days ago or more).
- `closed` and `sent`: the rows behind the totals (a `closed` row is one recipient, a `sent` row one handoff with its
  recipients), newest first, at most 200 each; the totals count everything.

## Files

A handoff carries up to 1,000 files (a folder is a set of files with relative paths). Files may be of any type; they are
stored and served as `application/octet-stream`, only ever downloaded, never shown inside a page. Limits: 100 MB per
file and 1 GB per handoff by default (set by the operator, never above 5 GiB), 50 uploads open at a time per person.
They are as private as the handoff: a file of a handoff you are not a party to is 404, whatever your role.

A file is **staged** first, then **sent** with a handoff. The bytes go from the browser to the storage with a presigned
request; they never pass this server.

1. `POST /handoff-files` `{ path, size }` (`contentTypeHint?` is ignored). `path` is relative, `/`-separated, at most
   500 characters, 20 deep, no `.`, `..`, empty segment, backslash, drive prefix or control character (400
   `invalid_input`, `details.reason`); two files of one handoff cannot differ only in case. 201 `{ file, upload }`:
   send the file to `upload.url` as a form POST of `upload.fields` followed by the file, within 15 minutes. A size over the
   per-file limit is 413 `file_too_large`; so is a total of staged files over the per-handoff limit.
2. `POST /handoff-files/:id/complete` checks what arrived: exactly the declared size, else 422 `file_rejected` and the
   file is removed. Only the uploader; doing it twice changes nothing. `{ file }`.
3. `POST /handoffs` with `attachmentIds` attaches ready staged files of the sender. Anything else (a file of somebody
   else, one not ready, one already sent, a repeated path, a total over the limit) is 422 `invalid_attachment`, the same
   answer whichever id was the cause.
4. `DELETE /handoff-files/:id` drops a staged file that was never sent (404 otherwise).

| Call                                | What it does                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /handoffs/:id/files`           | The files of a handoff I may read: `{ files: [{ id, path, size, contentType }] }`. Database only.       |
| `GET /handoff-files/:id/url`        | A signed download link, valid 10 minutes: `{ url, expiresAt }`.                                         |
| `GET /handoffs/:id/manifest`        | One link per file, valid 10 minutes, and `totalBytes`; a recipient's row moves from `new` to `downloaded`. |
| `GET /handoff-files/:id/text`       | A text file up to 200 KB as data: `{ text, truncated }`. 413 `file_too_large_to_read`, 415 `not_text`.   |

File links and the manifest are for the parties of a handoff that is released and not canceled (the sender included);
before release or after a cancel they are 404. Without file storage configured, every file call but the list is 503
`storage_unavailable`. File calls have a limit of their own, 1,200 a minute per person, so a folder can be sent.
Canceling or taking back a handoff removes its files from the storage.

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
`invalid_recipient` 422 · `invalid_attachment` 422 · `file_too_large` 413 · `file_rejected` 422 ·
`file_too_large_to_read` 413 · `not_text` 415 · `too_many_attachments` 409 · `storage_unavailable` 503 · `already_released` 409 ·
`not_released` 409 · `invalid_transition` 409 · `nudge_too_soon` 429 (`details.retryAfterSeconds`, `Retry-After`) ·
`rate_limited` 429.
