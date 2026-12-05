# How offline works

Torch keeps working when the connection drops. The screens draw from a copy on the person's own device, and every
change a person makes is saved on the device first and sent to the server as soon as the server can be reached. This
page says what the device keeps, how a waiting change is sent, and what the person sees when something goes wrong. The
decision behind it is [ADR 0001](adr/0001-sync-engine.md); the code is `apps/web/src/sync/outbox.ts`.

## What is kept on the device

Two things, both in the browser, and both named after the workspace and the person who signed in (the first 8 characters
of the member id), never after the product:

- **A copy of what the person may see.** Issues, comments, documents and the rest of what the server lets that person
  read, in one database per workspace in the browser's private file system. A screen draws from it before the network
  answers, and the server keeps it current. When a new version changes the layout of the copy, the old copy is
  deleted and downloaded again (the copy of the people now says whether a row is a person or a service account, so
  the first start after that version downloads it once more).
- **The writes that wait.** Every change that has not reached the server yet, in a separate IndexedDB database. A new
  layout of the copy never deletes them.

A browser that cannot keep files (a private window, for example) still works, from memory: changes are sent as usual,
but they do not survive a reload.

These changes go through the queue: editing and creating issues, everything in the issue panel (description,
subscribing, relations, links), comments, documents and removing an attachment. Saved views, issue templates and the
settings screens are online writes: they need a connection, and say so when they fail.

## How a write waits, and the order it is sent in

A change shows on the screen at once. It is also saved on the device and put in a queue:

- **One at a time, in the order the changes were made.** A write that gets no answer (no connection, a server error or
  `429`) stays at the head of the queue and is tried again after 1 second, then 2, 4, 8 and so on up to 30 seconds. The
  browser coming back online ends the wait early. Nothing behind it is sent first.
- **Changes made together are saved together.** A bulk edit of many issues is one batch on the device: every write of it
  is stored, in order, or none is.
- **Each tab sends its own writes.** Every tab holds a lock for as long as it lives. When a tab closes, another tab of
  the same browser adopts its waiting writes, and exactly one tab gets each write, so no write is sent by two tabs. A
  browser without Web Locks adopts what it finds when a page opens, and nothing after that.
- **Closing the page right after a change.** Between the change and the end of the save on the device (a matter of
  tens of milliseconds) the page would lose the write if it ended, so the browser asks before it lets the person leave.
  This prompt exists only while such a write is being saved; it never shows for writes that are already on the device.

## What "N waiting" counts

A line at the top of the page says it: "Offline, 3 waiting" while the browser reports no connection, "3 waiting to
send" while it is online and writes still wait, and "Offline" while it is offline with nothing waiting. With a
connection and an empty queue there is no line.

The number is every write stored on the device for the workspace that has not been sent yet, **including the ones made
in other tabs of the same browser**. A write counts from the moment it is on the device, not before.

## A replay is safe

Every write gets a random `Idempotency-Key` when it is made. The key is stored with the write and sent on every attempt:
after a reload, and by another tab that adopted the write. If a request reached the server but the answer was lost, the
next attempt finds the key and gets the first result back (with the header `Idempotent-Replayed: true`) without
changing anything. The same key with a different body is refused with `422 idempotency_key_reused`. The server keeps a
key for 24 hours; see [Idempotency](api/issues.md#idempotency) in the issues API. The end-to-end tests send one write
twice, once from a page that never heard the answer and once from a second tab, and check that it is one change.

## When the server refuses

The answer to a write decides what happens next:

| Answer                  | What happens                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `2xx`                   | Done. The screen keeps showing the change until it has come back through sync.                            |
| No answer, `5xx`, `429` | Kept, in the same place in the queue, and tried again later.                                              |
| `401`                   | The session ended. Kept on the device, first in the queue, and sent after the person signs in again.      |
| `403`, `404`            | The person lost access to what the write touches. Dropped, never sent again, and the person is told.      |
| Any other `4xx`         | The server refuses the change. Dropped, the edit on the screen is rolled back, and a message says why.    |

- A screen that is still waiting on the write shows the message itself. When the page was reloaded meanwhile, nobody is
  waiting, so a notice says "A change was not saved" with the reason.
- A new issue the server refuses says "Could not create" with its title and the reason, and offers "Edit again", which
  opens the create dialog with what the person had typed.
- Access can be lost in two ways: the person is removed from a team, or made a guest, who edits only the issues they
  created. When a team is lost, every waiting write of that team is dropped together, except the one being sent right
  now, which gets its own answer. The person is always told, because the screen of that team is gone with the team.

## When the session ends

A session that ended while changes waited (it expired, or an admin ended it) answers every write with `401`. That is not
a refusal of the change, so nothing is dropped:

- The write stays where it is, first in the queue, with its record on the device, and so does everything behind it. The
  device stops sending for that workspace: no timer retries it, and a write made meanwhile is stored and counted but not
  sent, so the order is kept.
- The line at the top says "3 changes wait for you to sign in. They are sent once you do." and links to the sign-in
  page. The edit stays on the screen.
- A shape that is answered `401` sends the page to the sign-in page as well. That redirect only changes the address: it
  deletes nothing, so the queue and the copy are still on the device. Only an explicit sign-out (above) wipes them.
- The same person signs in, the workspace opens, and the queue is sent in its original order with its original keys, so
  a write the server had already applied is answered with the stored result and not applied twice (the server keeps a
  key for 24 hours).
- Another person who signs in on that browser never sees the queue and never sends it: it belongs to the first person's
  device names, and it is removed when the new session starts (see "Shared computers"). A person who was deactivated
  cannot sign in, so their queue stays on the device until someone signs out there or another person signs in.

## An issue made offline

An issue created without a connection shows at once in the list and on the board, with its team key and `…` where its
number will be, as in `ENG-…` (the server numbers an issue when it answers), and a hint that it is waiting. Until the
server answers it has a temporary identifier made from the write's `Idempotency-Key`, and it cannot be edited, selected
or moved. It is drawn from the waiting writes on the device, so it shows the same in every tab and after a reload. When
the server answers, the row gets its real number.

## What a reload does

The waiting writes stay in IndexedDB. The new page reads them, adopts those of tabs that are gone, shows the count in
the line at the top straight away, and goes on sending in the same order with the same keys. The device copy draws the
screens before the network answers. The end-to-end tests reload with a write waiting and check that it is sent after
reconnecting, with its original key.

## Signing out with writes waiting

Writes that never reached the server are lost when the device is wiped, so signing out first tells the person how many
there are: "3 changes have not reached the server yet. Signing out deletes them from this device." The person can
**Stay signed in**, or **Sign out and discard**. With nothing waiting, signing out asks nothing.

Signing out then:

1. tells the other tabs of the browser to let go of the device, and waits up to 3 seconds for their answers;
2. ends the session on the server;
3. deletes, for every workspace of the session, the copy and the waiting writes;
4. sends every tab to the sign-in page.

## Shared computers

The aim is that after a person signs out, nothing of them stays on the browser.

- **Signing out** removes both the copy and the waiting writes, as above. A wipe that could not finish is remembered and
  completed the next time a signed-in page opens on that browser.
- **A session that ended without a sign-out** (it expired) leaves the files behind, because nobody was there to wipe
  them. They cannot be read by another person: every name on the device carries the workspace and the member. When
  anyone signs in on that browser, everything on the device that does not belong to the new session's workspaces and
  members is removed first, so the next person finds nothing of the earlier one. The same person signing in again keeps
  their own copy, and the writes that were still waiting are sent.
- **One gap remains.** A background tab that is frozen for longer than the 3 seconds the sign-out waits can come back
  after the wipe and recreate a database file for the person who signed out. The file is named for that person, so
  nobody else's session can open it, and when someone else signs in on that browser it is removed with the rest, as
  above.

The end-to-end test `device-privacy.spec.ts` covers the second case: it lets the owner's session expire with a write
waiting, signs in as the admin on the same browser, and checks that nothing of the owner is left. `outbox.spec.ts`
covers the same person coming back: the write survives the redirect to the sign-in page and is sent once afterwards.

## Limits

- **100 saved views** per person per team, personal and shared views together. The 101st is refused with
  `409 view_limit` and the message "You can have at most 100 views in a team. Delete one before you create another."
- **200 issues** in one bulk edit. With more selected, the bulk bar asks for a smaller selection and changes nothing.
  Each issue of a bulk edit is its own write, so the server can refuse some and accept the rest; the result says
  "Changed 48 of 50" and offers to show the refused ones.
