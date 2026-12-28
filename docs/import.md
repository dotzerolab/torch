# Moving a workspace from Linear

For the person who does the move. It is done from Settings, "Import from Linear", by an owner or an administrator.
Nothing is ever written to Linear: until you finish the move, your team can go on working there, and you can import as
often as you like.

- [Before the first real import](#before-the-first-real-import): the list to tick.
- [The move, in order](#the-move-in-order)
- [What comes over, and what does not](#what-comes-over-and-what-does-not)
- [Who sees what](#who-sees-what)
- [Importing again](#importing-again) · [Finishing](#finishing) · [Going back](#going-back)
- [Size and time](#size-and-time) · [When something stops](#when-something-stops) · [For integrators](#for-integrators)

## Before the first real import

Set up the server first: `SECRETS_KEY` and file storage (`S3_*`), as in [the deployment guide](deploy.md). Then:

- [ ] **A backup was made, and restored once** to a scratch server, database and file storage both. It is the only way
      back.
- [ ] **The public schema check passes**: `pnpm import:schema-check` compares what the import asks Linear for with the
      schema Linear publishes. It downloads that one public file and needs no key.
- [ ] **Your colleagues have signed in here once.** A person is matched by email address only after their first sign-in.
      Everybody else is created without the right to sign in and needs an invite later.
- [ ] **The private teams were looked at.** For each one, who is in it in Linear, and whether the person making the key is
      a member: a private team they are not in is invisible to the import.
- [ ] **Saved views that belong to no team were noted down.** Your own and the workspace's views are not brought over,
      since a view here belongs to a team. Make again, in a team, the ones you still need.
- [ ] **The key is ready** (below).
- [ ] **A check was run and its report read**, the table "Who will see what" first.

## The move, in order

1. **Make the key.** In Linear, make a personal API key with the permission "Read only" and access to all teams, as
   somebody who is a member of every private team you want to move. If only administrators may make keys in your Linear
   workspace, ask one.
2. **Connect** with it. The key is kept sealed, never shown again, and removed when the import ends, when you disconnect,
   or 24 hours after it was typed.
3. **Choose the teams**, mark those that should be private here, and pick the team that receives the documents of the whole
   Linear workspace (or none).
4. **Check.** The check reads Linear and writes nothing here. Read the report: who will see what, the people, what is not
   imported, and every line under "Needs a look". Problems that block an import are at the top.
5. **Import.** The page can be closed: the run goes on, and resumes by itself after a restart of the server.
6. **Invite** the people who have not joined, from the report or from the same screen.
7. **Import again** as often as you need while the team still works in Linear.
8. **Finish the move** team by team, when that team stops using Linear.

## What comes over, and what does not

| Comes over | Notes |
|---|---|
| Teams, workflow states, labels | A multi-select label group becomes a plain group; "duplicate" states become "canceled" |
| Cycles, past and current, with their charts | A pause between cycles is not kept |
| Issues with their number, dates, author, assignee, sub-issues, relations, subscribers, estimates, due dates | T-shirt sizes become the points behind them; one history line says where each issue came from |
| Comments, threads, resolved state, common reactions | Custom emoji reactions are dropped; a text over the limit is cut, and the whole text kept as a file |
| Projects, milestones, updates, public initiatives | Comments on them are added to their text, under a dated heading |
| Documents | A personal document stays in Linear |
| Links, and the files inside texts | A file over `IMPORT_MAX_FILE_BYTES` keeps pointing at Linear's copy |
| Saved issue views of a team, with simple filters | |
| Issue templates of a team | |

Not imported: private initiatives (everybody here would see them), personal documents, views of no team (yours or the
workspace's) and views of projects or initiatives, filters the views here cannot express, templates other than issue
templates, notifications, integrations, automations and webhooks. The report names what it left out.

## Who sees what

- A team that is private or restricted in Linear is private here. You can also make any team private here before
  importing.
- A private team gets only people who have signed in here and were matched by their own address. The others are listed as
  waiting; after they join, the next import adds them, or a member of the team does.
- Roles of people already here are never changed. A person the import creates is a member, or a guest if a guest in Linear,
  never an administrator.
- A public team is seen by every member here, as always. When that is more people than in Linear (somebody with no Linear
  account, a guest there who is a member here), the report names them, and the import waits for your confirmation.

**The table covers teams only.** What belongs to no team is not in it, and the report says so under the table when a
public initiative or a document of the whole workspace comes over:

- A **public initiative**, with its updates and comments, is seen by every member here who is not a guest, including
  somebody who has no Linear account or is a guest there.
- The **labels of the workspace** are seen by everybody here.
- A **document of the whole Linear workspace** is seen by whoever sees the team you picked for it, guests of that team
  included. Pick the team with that in mind, or pick none.

## Importing again

Each import reads everything again and writes only what changed. Per field: what changed only in Linear is taken; what
changed only here stays; what changed in both stays as it is here and is listed, at every run, until the two match (or
choose "Take Linear's" for that run). Issues deleted in Linear are archived here if nobody touched them here. If more than
a few of a team are missing at once, nothing of that team is archived, because the key has probably lost access to it.

Use a key that sees at least the same teams as the first one.

## Finishing

While a team is being moved, **new issues are refused in it**, on every screen and tool; editing, commenting and files work
as usual, and its cycles do not roll over. "Finish the move" ends that for the teams you choose: new issues are numbered
after the highest number, and no further import into those teams is possible. It cannot be undone.

Finish only when the report shows no file still in Linear, then tell your team to stop using Linear.

## Going back

Before finishing, Linear is as it was: your team can simply go on there. What was imported stays here; there is no button
that removes it. To remove it, restore the backup made before the first import, database and file storage together, which
also removes what people did here since. Turning the import off (unset `SECRETS_KEY`) removes nothing.

## Size and time

The import was measured with 60 people, 15 teams (the largest with 8,000 issues), 20,000 issues, 100,000 comments and
10,000 files.

Measured into a new database, with the server, the database, the sync service and the file storage on one laptop and a
local stand-in in place of Linear, so **without the network and without Linear's limits**:

| Step | Measured (three runs) |
|---|---|
| Check | about 30 to 90 seconds |
| Import: read, plan, write and publish, copy 10,000 files (2.4 GB) | about 2 to 4 minutes |
| Writing and publishing alone, while people go on working | 40 to 60 seconds |
| A second check and import with nothing changed | 2.5 to 3 minutes |
| Server memory above idle | up to 350 MB |
| Meanwhile: listing and changing issues (95th percentile) | under 100 ms |
| Meanwhile: a change reaching another browser | under 100 ms |
| Afterwards: opening the largest team in a new browser | about 1.2 seconds |

With Linear itself the time goes into reading it. Linear allows each person a number of requests and of complexity points
an hour (3,000,000 points), shared by all their keys and tools. One read of a workspace of this size is about 1,300
requests and, by Linear's published rule, about 4 million points: more than an hour's quota. A check reads everything
once and the import reads it again, so at this size **allow about two hours** for the two. The run says until when it
waits and goes on by itself; start early in the day, since the key lasts 24 hours. A workspace a quarter of this size fits
in the quota.

The server needs 2 GB free in its temporary folder, and file storage for twice the size of the files in Linear.

While it imports, the server runs `ANALYZE` on the tables it fills: in a new database, waiting for PostgreSQL to count
them on its own would make the first import many times slower. The role of the server must own its tables (it does when
the migrations ran with the same `DATABASE_URL`); otherwise PostgreSQL skips the statement with a warning.

## When something stops

| Code or message | What to do |
|---|---|
| `unauthorized` | Linear refused the key: check it was not revoked and that its owner is not suspended, then type it again |
| `key_expired` | The key was removed after 24 hours: type it again; the run goes on from where it was |
| `busy`, or "Linear's limit is reached" | Wait; a running import continues at the time shown |
| `retry` | Linear or the database did not answer: the run tries again up to five times by itself |
| `gave_up` | Five tries failed: look at the server log and at Linear's status, then start again; what was written stays |
| `idle_expired` | A paused run nobody came back to for a day: start again |
| `blocked` | The report holds a problem: `team_key_taken`, `team_key_invalid`, `team_finished`, `team_changed` (leave that team out), `email_twice` (give one person another address), `storage_off` (set `S3_*`), `exposure` (read the table and confirm, or make the team private) |
| `too_many_issues` | Choose fewer teams |
| `people_changed` | People or teams changed between the check and the import: check again |
| `starter_changed` | Whoever started the run is no longer an owner or administrator: an owner starts it again |
| `dry_run_needed` | The choices changed or the check is old: check again |
| `wrong_workspace`, `key_sees_less` | Use a key of the same Linear organization that sees every team of the run |
| `exposure_hidden` | Somebody who is in the private team concerned has to start the import |
| `sign_in_again` | Importing and finishing need a sign-in in the last hour |
| `tls_checks_off` | Remove `NODE_TLS_REJECT_UNAUTHORIZED=0` (an internal certificate goes in `NODE_EXTRA_CA_CERTS`) |
| `count_mismatch` | Linear changed while it was read: check again |
| `file_failed`, `file_too_large` | The text still links Linear's copy: import again, or raise `IMPORT_MAX_FILE_BYTES`; keep Linear open meanwhile |

## For integrators

- Imported issues do **not** appear in `/api/v1/events`: the import is silent, and each team gets one `import.completed`
  record that the feed does not serve. List the issues again after an import. They keep Linear's `updatedAt`, so a filter
  on "updated since now" will not find them.
- Texts may contain `embed:<id>` references to files. A signed-in person reads such a file at
  `/api/w/<workspace>/files/<id>`; an API token cannot.
