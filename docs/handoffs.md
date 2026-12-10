# Handoffs

A handoff passes a piece of work from one person to others: a Markdown text, a one-line message, an optional project tag,
a link to an issue and a place in a reply thread. This page is the model. The calls are in
[the REST contract](api/handoffs.md) and the rules of who may do what in [permissions](permissions.md#handoffs).

## Who sees what

A handoff belongs to the workspace, not to a team, and it is **private to the person who sent it and the people it was
sent to**. Owners and admins do not see handoffs they are not part of: not the text, not the title, not that one exists;
they get the same "not found" as anybody else. Handoffs never reach the integrator API or its event feed, and a service
token cannot call any handoff route.

- A **recipient** sees a handoff from the moment it is released until the sender cancels it.
- The **sender** sees it at every stage, including the 60 seconds before release.
- The **issue** a handoff links to is shown only to a reader who can see that issue's team; for anyone else the link is
  hidden, with no identifier and no title.
- A **guest** sends only to the people who share a team with them, receives only from them, and sees only the
  co-recipients they share a team with.

Team load and the period report, which list who has what, show titles to every member who is not a guest.

## The 60-second window

Sending does not publish. A sent handoff is held for 60 seconds (`releaseAt`) and the sender can take it back
(`undo`): it is deleted, as if it had never been sent. Nothing leaves before the window closes: no event, no notification,
no email. A job that runs every few seconds publishes the handoffs whose window has closed and writes the
`handoff.sent` event, so a handoff arrives within a few seconds after the minute is over. If a recipient has been
deactivated in the meantime, the handoff is still released to the others and the sender sees that person as unreachable.

Sending twice with the same `Idempotency-Key` (a double click, a retry after a timeout) makes one handoff.

## Status

Each recipient has a step of their own:

| Step         | Meaning                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `new`        | Sent, not opened.                                                             |
| `downloaded` | Opened (the first read that takes it, or marked by the recipient).             |
| `working`    | Being worked on.                                                              |
| `done`       | Finished by the recipient, or closed for them by the sender.                  |

Moving forward is allowed from any step; going back is not, except that a recipient can **reopen** a finished handoff
(`done` to `working`), which also undoes a close made by the sender. Only the recipient sets their own step.

## What the sender can do

- **Nudge** a recipient who has not finished: at most **one nudge per hour** per recipient per handoff, to a named
  person or to everyone still open (those too soon are listed, not refused).
- **Cancel** it: it leaves every inbox at once, released or not. An unreleased one is never published.
- **Close it for** some or all recipients: their step becomes `done`, marked as closed by the sender. It is quiet (nobody
  is told) and the recipient can reopen it.
- **Undo** it, inside the window only.

## Limits

Title 200 characters on one line; text 100,000 characters; message 200 characters on one line; project tag of letters,
digits, `.`, `_` and `-` up to 64; 1 to 50 recipients. Files and folders are not part of a handoff yet.

## Events

Release, status changes, nudges, cancels and closes write events to the outbox with ids and numbers only, never a title,
text, message or file name, and with no team, so the feed readers never return them.
