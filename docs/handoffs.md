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
digits, `.`, `_` and `-` up to 64; 1 to 50 recipients; up to 1,000 files, 100 MB each and 1 GB together by default (see Files).

## Files

A handoff can carry files and whole folders (a folder is a set of files with relative paths). Any type is accepted. A file
is never shown inside a page: it is stored as `application/octet-stream` and only downloaded, from a link that lives 10
minutes. A text file up to 200 KB can also be read as plain text. "Download all" gets one link per file and builds the
archive in the browser, so the bytes never pass the server.

- A file is as private as its handoff. Nobody who is not the sender or a recipient can read it, list it or get a link to it,
  an owner or an admin included, and nothing about a file is in any event or notification of other people.
- Files are staged first, sent with the handoff, and fixed from then on: what was checked at upload is what the recipient
  downloads. A staged file never sent is removed after 24 hours, with its objects.
- Canceling a handoff or taking a send back removes its files from the storage.
- Paths are labels: `..`, absolute paths, backslashes, drive prefixes and control or bidirectional characters are refused,
  and two files cannot differ only in case.

## In the web app

- **Compose.** "New handoff" in the Inbox, "Hand off…" in the palette and in the menu of an issue (the text then starts
  with the issue's link, state and the start of its description, all editable), and "Reply" on a received handoff (to its
  sender, in the same thread). Nothing is sent until Send is pressed. The draft is kept in the tab's session storage, per
  workspace: a reload keeps it, closing the tab or signing out removes it, and sending wipes it.
- **One key per send.** Pressing Send twice sends once. After a network error, a timeout or a server error the same
  `Idempotency-Key` is kept whatever is edited, so the first request cannot be doubled; if the content was edited, the
  server answers that the key is known and the screen says the earlier send may have gone through, with "Check Sent"
  and "Send as new". A refusal that proves nothing was created (a 4xx) drops the key.
- **Undo.** After Send a toast counts down the 60 seconds (the server's own window, counted from when the answer arrived).
  Undo takes the handoff back and puts the draft back in the composer; its files are deleted with it, so they are added
  again. Sent shows the same countdown for anything still inside the window.
- **Files.** Drop files or a folder, or use the two buttons. Every path is checked in the browser with the rules of the
  server before any request (`..`, absolute paths, backslashes, drive prefixes, control characters, empty or duplicate
  names ignoring case, more than 1,000 files); a refused file is listed and never sent. At most four files upload at a
  time; Send waits for them, and a file that failed does not hold the others back but is named as not sent.
- **Download all.** The zip is built in the browser from the manifest. Each manifest path is checked again and one that
  fails is skipped and reported, never written; two paths that differ only in case get a numeric suffix
  (`notes (2).txt`) instead of overwriting each other; a file that cannot be fetched is reported and the rest are zipped.
  With the File System Access API the zip streams to the file the person picks; otherwise it is built in memory up to
  500 MB, and larger sets are offered as links one by one. The links are signed and live ten minutes: they are kept in
  memory only, never logged or stored.
- **Screens.** Sent (`g s`), Team load and Report for everyone but guests (the addresses send a guest back to the Inbox).
  The report is tables only; last week by default, this week, the last N days or two dates, in the person's own time zone.
- **Notification settings.** One tab for every role: for each kind of notification, whether it reaches the person in the
  app and by email, saved as soon as it is changed.

## Events

Release, status changes, nudges, cancels and closes write events to the outbox with ids and numbers only, never a title,
text, message or file name, and with no team, so the feed readers never return them.
