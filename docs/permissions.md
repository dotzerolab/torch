# Roles and permissions

Every person in a workspace has one role: owner, admin, member or guest. This page says what each role can do, how
public and private teams and guests work, how a service account (an external system's identity) fits in, who can see
email addresses, what the audit log keeps, and how the server answers when something is refused. The rules live in one module, `packages/shared/src/permissions.ts`. The server
decides with it on every request; the web app only uses it to hide what the server would refuse anyway.

## Roles

| Role   | Can do                                                                                                                                                                     |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner  | Everything an admin can, plus granting and removing the admin and owner roles.                                                                                             |
| Admin  | Invite people, deactivate and reactivate members and guests, move people between member and guest, create and edit teams, and manage the people of the teams they can see. |
| Member | Work in every team they can see: read and edit its issues. Edit their own profile.                                                                                         |
| Guest  | Work only in the teams they belong to: read every issue there, create issues and edit only the ones they created. See only the people who share a team with them.          |

Everybody edits their own profile: name, handle, language and time zone. Nothing else about a person is a profile
field.

Three rules hold for every role:

- **Nobody changes their own role or deactivates themselves.** Ask another owner or admin.
- **A workspace always has at least one active owner.** Demoting or deactivating the last one is refused.
- **An admin can never create, keep or remove an admin or an owner, by any route.** That covers a role change, an
  invitation and a reactivation. An admin can deactivate, reactivate and change the role of members and guests, and
  invite members and guests; only an owner does any of this for an admin or an owner.

## What each role can do

| Action                                                                                           | Owner | Admin | Member | Guest |
| ------------------------------------------------------------------------------------------------ | :---: | :---: | :----: | :---: |
| See the issues of a team they can see                                                            |  yes  |  yes  |  yes   |  yes  |
| Create an issue; follow or unfollow an issue themself                                            |  yes  |  yes  |  yes   |  yes  |
| Edit, archive, relate or link any issue of a team they can see; add or remove another subscriber |  yes  |  yes  |  yes   |  no   |
| The same on an issue they created themself                                                       |  yes  |  yes  |  yes   |  yes  |
| Comment, react and resolve threads on an issue they can see                                      |  yes  |  yes  |  yes   |  yes  |
| Edit their own comment                                                                           |  yes  |  yes  |  yes   |  yes  |
| Delete their own comment                                                                         |  yes  |  yes  |  yes   |  yes  |
| Delete another person's comment                                                                  |  yes  |  yes  |   no   |  no   |
| Attach files to an issue they can see, and read its files                                        |  yes  |  yes  |  yes   |  yes  |
| Remove a file they uploaded                                                                      |  yes  |  yes  |  yes   |  yes  |
| Remove a file somebody else uploaded                                                             |  yes  |  yes  |  yes   |  no   |
| Read the documents of a team they can see                                                        |  yes  |  yes  |  yes   |  yes  |
| Create, edit and archive the documents of a team they can see                                    |  yes  |  yes  |  yes   |  no   |
| Find an issue by its text: only in teams they can see                                            |  yes  |  yes  |  yes   |  yes  |
| Mention a person (`@`) in a team they can see: see below                                         |  yes  |  yes  |  yes   |  yes  |
| Keep a personal saved view in a team they can see                                                |  yes  |  yes  |  yes   |  yes  |
| Share a saved view with the team                                                                 |  yes  |  yes  |  yes   |  no   |
| Start an issue from a template of a team they can see                                            |  yes  |  yes  |  yes   |  yes  |
| Create, edit and delete the templates of a team they can see                                     |  yes  |  yes  |   no   |  no   |
| Edit or delete the shared view of another person                                                 |  yes  |  yes  |   no   |  no   |
| Read the labels and workflow states of the teams they can see                                    |  yes  |  yes  |  yes   |  yes  |
| Create, edit and archive labels of a team they can see                                           |  yes  |  yes  |  yes   |  no   |
| Create, edit and archive labels of the workspace                                                 |  yes  |  yes  |   no   |  no   |
| Create, edit and archive workflow states of a team they can see                                  |  yes  |  yes  |   no   |  no   |
| Edit their own profile                                                                           |  yes  |  yes  |  yes   |  yes  |
| See the list of people with their email addresses                                                |  yes  |  yes  |   no   |  no   |
| Invite, resend and revoke invitations (member and guest roles)                                   |  yes  |  yes  |   no   |  no   |
| Invite, resend and revoke invitations (admin and owner roles)                                    |  yes  |  no   |   no   |  no   |
| Deactivate and reactivate members and guests                                                     |  yes  |  yes  |   no   |  no   |
| Deactivate and reactivate admins and owners                                                      |  yes  |  no   |   no   |  no   |
| Change a role between member and guest                                                           |  yes  |  yes  |   no   |  no   |
| Grant or remove the admin and owner roles                                                        |  yes  |  no   |   no   |  no   |
| Create teams                                                                                     |  yes  |  yes  |   no   |  no   |
| Rename teams, make them public or private, manage their people                                   |  yes  |  yes  |   no   |  no   |
| List the private teams of the workspace (name, key, head count)                                  |  yes  |  yes  |   no   |  no   |
| Add themselves to any team, a private one included                                               |  yes  |  yes  |   no   |  no   |

"Teams they can see" is explained next; managing a team (rename, privacy, people) needs a team the admin or owner can
see, with one exception: joining it themselves.

Issue rules in short, all inside the teams a person can see (a team they cannot see answers 404, never 403):

- Anybody who can see a team creates issues in it and reads all of them. An owner, admin or member also edits every
  issue, archives and unarchives it, and manages its relations, links and subscribers. **A guest edits only the issues
  they created; every other issue of their team they read and comment on.** Everybody manages their own subscription;
  adding or removing someone else needs the right to edit the issue, and the person added must be able to open it. An
  archived issue is read-only until unarchived.
- The rule judges the issue a request is made on. A guest may relate an issue they created to any issue they can see,
  and may create a sub-issue under an issue they did not create (the parent only gains a child); they cannot add or
  remove a relation, a link or a sub-issue from the page of an issue they did not create. The creator of an issue never
  changes, so a person made a guest keeps editing the issues they created, and an issue that is only assigned to a
  guest stays read-only for them.
- A relation or a sub-issue parent may point at an issue of another team only if the person can see that team. The
  relations a team syncs hold ids, never the title or number of an issue in a team the person cannot see, and not the
  team ids of either end. The related id of an issue in a hidden team is still visible, as an id alone.
- Labels of a team: anybody but a guest who can see the team defines, edits and archives them. Labels of the workspace
  and the workflow states of a team: owners and admins. Guests read all of them.
- Comments follow the issue's team, guests included. Only the author edits a comment; the author, an owner or an admin
  deletes it (the thread keeps a tombstone). Comments are read-only on an archived issue; see the
  [comment API](api/comments.md).
- Files follow the issue's team, guests included. The uploader, or anybody but a guest, removes a file. A file is read
  through a link that is minted per request after the permission check and lasts 60 seconds, so losing access to the
  team ends access to its files at once. Uploads are read-only on an archived issue; see the
  [attachment API](api/attachments.md).
- Documents belong to a team. Everybody who sees the team reads them (a list never carries the text); everybody but a
  guest writes them. An archived document is read-only until unarchived; see the [document API](api/documents.md).
- Saved views belong to a team. A personal view (not shared) is read and edited by its owner alone: nobody else lists it,
  an owner or admin included (it answers 404). A shared view is read by everybody who sees the team; its owner edits and
  deletes it, and so does an owner or admin. Only the owner of a view changes whether it is shared, and a guest keeps
  personal views only (a member who owns a shared view and is made a guest can delete it or make it personal, not edit
  it while it is shared). Writes to views count against the same 60 a minute per person as comments and documents. A
  person who stops seeing the team stops seeing its views.
- Issue templates belong to a team. Everybody who sees the team uses its templates, a guest included; an owner or admin
  who sees the team creates, edits and deletes them (a member or guest gets 403, a person who cannot see the team 404).
  A team keeps at most 50. A template holds ids that are checked when it is saved; a guest who cannot see the person a
  template names as assignee receives it without that person. Writes count against the same 60 a minute per person as
  comments and documents; see the [template API](api/templates.md).
- Mentions: `@handle` is plain text. The `@` menu of a team offers the active people who can see that team and whom the
  person typing can see: a private team offers only its members (an owner or admin outside it is not offered, and cannot
  ask: 404), a guest is offered only the people who share a team with them, and a deactivated person never. The list
  carries an id, a name and a handle, never an email or a role; see the [search API](api/search.md).
- Issues, labels and workflow states are archived, never deleted; see the [issue API](api/issues.md). Saved views are
  deleted.

## Teams: public and private

- **A public team** is visible to every owner, admin and member of the workspace. A guest sees it only when they are
  in it.
- **A private team** is visible only to its members, whatever their role. An owner or admin who is not in it does not
  see its issues or its people. They find it in the management directory (`GET /api/w/:workspaceId/admin/teams`),
  which lists only the key, the name, the number of people and whether they are in it. From there an owner or admin
  can add themselves, which is recorded in the audit log; once they are in, the team is as visible to them as to any
  other member. This is the only way into a private team that is not a plain invitation by one of its members, and it
  exists so that a private team can never be lost for good.
- A private team always keeps at least one member: the last one cannot be removed, and a team cannot be made private
  while it has nobody in it.
- The person who creates a team is its first member. A new team starts with six workflow states. A team key (such as
  `ENG`) is part of every issue identifier and never changes.
- A guest edits only the issues they created; every other issue of their team they read and comment on. Everybody else
  who sees a team edits all of its issues.

## Guests

A guest is an outside person (a client, a contractor) who works in one or two teams:

- They see only the teams they belong to. A public team they are not in does not exist for them.
- They see themselves and the people who share a team with them, nobody else.
- They never see email addresses.
- A guest invitation must name at least one team, because a guest without a team could see nothing.
- They create issues in their teams and edit only the issues they created (the creator never changes); every other
  issue of their team they read and comment on. They also react, attach files, follow an issue themself and keep
  personal saved views on every issue they can see. A write to an issue they did not create answers 403 `forbidden`.

## Service accounts

A service account is the identity of an external system (an integrator) that creates and reads issues through the API
with a bearer token. It is a guest, so every rule above that applies to a guest applies to it unchanged, and a rule
written for people that missed it fails closed. See [service-tokens.md](service-tokens.md) for how to make one.

- **It reads every issue of the teams an admin listed on it, creates issues there, and edits or archives only the
  issues it created.** It reads workflow states and labels, follows the event feed of its teams, and finds a person of its teams by exact email
  address (the answer never holds an email). A leaked token can change only what the integrator itself
  made, never an issue a person made.
- **One account holds several tokens.** Issues stay editable across a rotation because their creator is the account,
  not the token.
- **A private team is listed only by someone who can see it.** An owner or admin who is not in a private team joins it
  first (audited), then lists it. An admin who cannot see a team never sees, and cannot remove, that team on an
  account: it is neither shown to them nor changed by their edit.
- **It never signs in.** Its address is reserved (`<id>@service.invalid`), no sign-in link or invitation goes there,
  and it never holds a session. Its handle starts with `svc-`; a person cannot choose a handle with that prefix.
- **It is never a person in a picker.** It cannot be an assignee, a subscriber or a mention, is not in the member
  list, and does not follow the issues it creates. The role, deactivation and team-member routes of people answer 404
  for it; its teams change only through its own routes.
- **Only owners and admins manage service accounts and their tokens**, in the workspace they belong to. A service token
  cannot call these routes, or any other route of the session API: the cookie API ignores `Authorization`, and the
  token API ignores cookies.
- **Everything it does is recorded as coming through the API** (the `api` client on every activity entry and event),
  with the account as the actor.
- **A team that counts as "has a member" counts people.** A private team that holds only service accounts is a team
  nobody can open, so the rules that keep a private team reachable do not count them.

### What a token can call

Every route of [`/api/v1`](api/v1.md), for a token of an account listed in team A of a workspace. `listed` is that
token; `unlisted` a token of an account that is not in team A; another workspace's token is `unlisted` for everything
here. The table is the one the tests run (`apps/server/src/v1/endpoints.ts`, 8 kinds of caller per row); a route that
has no row there fails the build.

| Route                                      | Listed in the team                            | Not listed (or another workspace)      |
| ------------------------------------------ | --------------------------------------------- | -------------------------------------- |
| `GET /me`                                  | its account, its teams, its limit             | the same, for its own teams            |
| `GET /teams`                               | the teams it is listed in                     | only its own teams                     |
| `GET /teams/{id}/workflow-states`          | the states                                    | 404                                    |
| `GET /labels`                              | the workspace's labels and the teams' own     | `teamId` of a team it cannot see: 404  |
| `GET /members?email=`                      | `{ id, name, handle }` of a person of its teams, never an email | the same empty list as for an unknown address |
| `GET /events`                              | the issue events of its teams                 | none of that team's; `teamId`: 404     |
| `GET /issues`, `GET /issues/{issue}`       | every issue of its teams                      | 404 (an issue it cannot see is "not found") |
| `POST /issues`                             | create in its teams                           | 404                                    |
| `PATCH /issues/{issue}`                    | only an issue its own account created; any other 403 | 404                            |

A revoked token, a deactivated account, no token, a session cookie in place of a token and a malformed token are all
401 on every route, whatever it is. Archiving, relations, links, subscribers, comments and attachments are not in v1.

## Handoffs

A handoff is text, files and a link to an issue sent from one person to others. It belongs to the workspace, not to a
team, and it is **private to the person who sent it and the people it was sent to**.

- **Who reads it:** the sender at every stage, and each recipient from the moment it is released (when the 60-second
  window to take a send back has closed) until the sender cancels it. **No role grants a read**: an owner or an admin
  who is not the sender or a recipient sees nothing of it, not the text, not the title, not that it exists. They get
  `404 not_found`, like anybody else who is not a party.
- **Who may be a recipient:** an active person of the workspace whom the sender can see. A guest can therefore send
  only to the people who share a team with them, and receives only from people who share a team with them; a recipient who
  is a guest also sees only the co-recipients they share a team with. A service account is never a sender or a recipient, and a service
  token reaches no handoff route at all.
- **Who changes it:** a recipient sets only their own status (new, downloaded, working, done) and may reopen it. The
  sender alone nudges (at most once an hour per recipient), cancels, closes it for a recipient and takes a send back
  during the window. A recipient or an administrator never does any of these for somebody else.
- **Files** are part of their handoff: the same parties, the same 404 for everybody else, whatever the role. Any active
  person (a guest included) may stage a file; who may receive it is judged when the handoff is sent. A download link or a
  text read needs a handoff that is released and not canceled, for the sender too.
- **The linked issue** is shown to a reader only when that reader can see the issue's team; otherwise the link is
  hidden, with no identifier or title.
- **Team load and the report** list who has what, with titles, for every member who is not a guest.

Nothing about a handoff reaches the integrator API or its event feed.

## Notifications

A notification is a line in a person's Inbox: a handoff they received, a mention, an assignment, a change to an issue
they follow. It is **private to its recipient**.

- **Who reads it:** the recipient. No role grants a read: an owner or an admin sees none of someone else's. Marking one
  read and archiving it are the recipient's too; an id that is not yours is ignored, never an error, so ids cannot be
  probed. A guest has notifications like anyone else (their own handoffs, mentions in the teams they belong to).
- **What it shows is judged when it is read, not when it was made:** the issue it points to appears only while the
  reader can see the issue's team, and a handoff only while the reader may read it. A notification whose subject the
  reader can no longer see is left out of the list and out of the count, and comes back if they regain the access.
  Titles are never stored in the notification, so a rename shows through.
- **Who is notified:** never the person who caused the change, never a service account or a deactivated member, and
  for a mention or a followed issue only a person who can see the issue's team. A handoff notifies only its sender and
  its recipients, and only once the handoff is released.
- **Service tokens** reach no notification route.

## Connected clients and personal tokens

A person can let another program act as them in one workspace: an application that connects through the sign-in
flow (a **connection**), or a script that holds a **personal token** they created in their settings. Either way the
program is the person: it sees what they see, no more, and what it writes is recorded under their name with the name
of the client next to it ("via Example client").

- **Scopes.** A token or connection holds scopes: `read` (look things up), `write` (create and change issues,
  comments and updates) and `handoffs` (send, take and follow the person's own handoffs). A fourth, `admin`, is reserved
  and not offered. Scopes only narrow: a scope never lets a program do what the person could not do themselves, and
  every action still runs the same permission check as in the app.
- **The role caps the scopes at every call.** The scopes stored with a token are what was granted; each call uses the
  granted scopes that the person's role allows at that moment. A person who is demoted, turned into a guest or
  deactivated, or removed from the workspace, loses the effect at the next call, with no change to the token. A guest
  may hold `read`, `write` and `handoffs`, and still sees only the teams they belong to and edits only what they created.
- **Who sees and revokes what.** A person lists and revokes their own personal tokens and connections, and sees
  their own call history. An owner or admin does the same for every member of the workspace (names, scopes, dates and
  last use only: never a secret, never the content of a call). Nobody else's, and nothing of another workspace. A token
  or connection that is not yours and that you may not manage answers 404, as if it did not exist.
- **Personal tokens.** A token shows its secret once, when it is created; only a hash is stored. It lasts 30, 90 (the
  default) or 365 days and never longer, and a person holds at most 20 live ones. The list shows the first characters
  of each token so it can be recognised, never the rest.
- **Handoffs stay private.** A token with the `handoffs` scope reaches the person's own handoffs, as the person does:
  being an owner or admin gives no access to a handoff of someone else, through a token either.
- **Deactivating a person ends their tokens and connections** in the same step as their sessions, so reactivating them
  (or an accepted invitation) never brings one back; the audit entry says how many were ended.
- **Service tokens are a different thing.** A service account's token (`trch_`) never works where a member's token does,
  and the reverse; both are refused as an unknown token.
- **The audit log** records when a personal token is created or revoked (scopes and lifetime, never the name) and when
  a connection is made, revoked or its refresh credential is reused.

## Moving a workspace in from another tool

Connecting to the other tool, running a dry run or an import, and finishing the move are for **owners and admins**.
A member or a guest gets 403, and a service account, which is a guest, can never run one.

- **A recent sign-in is needed** to connect, to start an import and to finish a move (a dry run changes nothing and does
  not ask). These actions ask that the person signed in during the last 60 minutes. The time
  is the one the session row was created at, which never moves: using the session does not make an old sign-in recent.
  A session that is older answers `sign_in_again`, and signing in again is all that is needed.
- **Only a person's own session.** A bearer token of any kind, a service token, a personal token or a connected client's
  token, never reaches these routes, whatever role the person has.
- **The key belongs to the person who typed it.** It is kept for a day at most, for an import until the import ends, and
  it is never opened again once that person is no longer an active owner or administrator. A run that waits for a new
  key is resumed only by a key of the same organization that sees every team the run was started for
  (`key_sees_less` otherwise).
- **A report is read per person.** Lines, counts and the summary about a private team the reader is not in are not
  shown: they are a number (`hidden`). A team that does not exist here yet is shown to the person who typed the key,
  or when it is public in the other tool. Lines about a file are shown to whoever sees the object that holds it. An
  exposure about a team a person cannot see cannot be confirmed by them (`exposure_hidden`).
- **Every step is in the audit log** (connected, disconnected, dry run started, started, completed, canceled, finished),
  with ids and counts only.
- **While a team is being moved it takes no new issues.** Creating an issue in it answers 409 `team_moving` on every
  surface (the web app, `/api/v1`, connected clients), after the permission check: a person who cannot see the team
  still gets 404, and the number is not used. Editing, commenting and files go on as usual. The team's cycles are not
  started, closed or rolled over, and completing one by hand answers 409 `team_moving`, until an administrator finishes
  the move; the first pass after that catches up once.

## Who sees email addresses

Owners and admins, in the member list and the invitation list, and nobody else. The member profile that syncs to
every device never carries an email address or a time zone, so a member or guest cannot read one even by looking at
the data their own device holds.

## Invitations

- An invitation carries a role and, optionally, teams. The link works for seven days; resending gives a new link and a
  fresh seven days, and the old link stops working at once. Revoking stops it immediately.
- To invite into a team you must be able to manage that team's people, so an admin cannot invite into a private team
  they are not in.
- Nobody is invited to the address of a service account (any `@service.invalid` address answers as for a member who
  is already in), and an invitation never brings a service account back.
- An invitation to the address of a deactivated person brings them back with the invited role. That is a
  reactivation, so it follows the reactivation rule: an admin cannot do it for a deactivated admin or owner.
- If the person who sent an invitation is deactivated or loses the right to hand out that role before it is accepted,
  the link stops working.
- Each person may send 30 invitations per hour, and a workspace holds at most 200 pending ones.

## The audit log

Every administrative action writes one audit entry in the same database transaction as the action itself, so an
action and its entry either both happen or neither does. Entries are recorded for:

- members: role changed, deactivated, reactivated, profile updated;
- invitations: created, resent, revoked, accepted;
- teams: created, updated, person added, person removed, owner or admin joined, team emptied (a private team left
  with nobody in it), planning settings changed (the names of the settings that changed, never their values);
- cycles: completed early by a person (the cycle number and how many issues moved on);
- service accounts: created, teams changed, deactivated; service tokens: created, revoked. Entries made by the
  operator command line have no acting member (empty), like a system action. No entry ever holds a token, a name or an
  address;
- connected clients: personal token created and revoked, connection created and revoked, refresh credential reused.

An entry holds the workspace id, the id of the person who acted (empty for a system action), the action, the kind and
id of the thing it was done to, the time, and a small set of details made only of ids, roles, counts and yes/no flags:
for example the old and new role, a team id, the number of teams of an invitation, or the names of the profile fields
that changed. It never holds an email address, a token, a link or any text a user typed: the code refuses to
write an entry whose details are anything but short values (text of at most 64 characters, numbers, yes/no flags).

## Cycles, projects, initiatives and triage

A project can span several teams, so it is judged by the list of its teams. Each rule below is one sentence:

- **A project is seen through any one of its teams.** If you can see at least one team of the project, you see it; if you
  see none, the project does not exist for you (404), and neither do its milestones, updates and documents. A guest sees it
  only through a team they belong to. A private team you are not in never counts, an owner or admin included.
- **Creating a project needs every team of it to be visible to you, and not being a guest.**
- **Editing a project, its milestones, its members and its archive state needs seeing every team of it, and not being a guest.**
  A mixed project (one team you see, one you do not) is read through the team you have and edited only by someone who
  sees all of them.
- **Adding a team to a project needs the right to edit the project and to see the team being added.**
- **Posting a project update is editing the project.** Only its author edits an update, and only while they can still edit the
  project (never a guest); its author, or an owner or admin who sees the project, deletes it.
- **Everybody but a guest sees initiatives; owners and admins create them.** An initiative is managed by an owner or admin,
  or by the person who owns it (never a guest).
- **Reading the cycles of a team is seeing the team.** Renaming a cycle or completing it early needs seeing the team and
  not being a guest.
- **Changing the cycle, triage and estimate settings of a team is for an owner or admin who sees the team.**
- **Working the triage queue of a team (accept, decline, snooze) needs seeing the team and not being a guest.**
- **A guest is locked into triage.** On a team with triage on, a guest's new issue always starts in the triage state (the state
  they ask for is ignored), and a guest cannot move an issue out of a triage state, their own included (403
  `triage_locked`). Service accounts and every other role are not locked; with triage off nobody is.

## How the server answers

| Status | Meaning                                                                                              |
| ------ | ---------------------------------------------------------------------------------------------------- |
| 401    | Not signed in, a session of another workspace, an expired session or a deactivated person.            |
| 403    | Signed in but not allowed to do this, for something the person can see. The body says `forbidden`.   |
| 404    | The id does not exist in your workspace, or exists but is not visible to you. The body says `not_found`. |
| 400    | The request body is not valid.                                                                       |
| 409    | A rule stops it: the last owner, a duplicate (email, invitation, team key, handle), or an empty private team. |
| 429    | Too many requests (a service token has its own limit per minute, with `Retry-After`).                |

Bodies are `{ "error": "<code>", "message": "<text>" }`; the web app shows its own translated text for each code.

A refusal never confirms that something exists. An id of another workspace, an id that does not exist, and an object
that is there but invisible to you (a private team you are not in, any team a guest is not in, a member a guest shares
no team with) all answer 404 `not_found`, identically. A 403 is only given for an object the person can already see.
Writes need an `Origin` header equal to the application URL.

## Keeping the rules honest

The rules are tested twice: `apps/server/src/permissions/matrix.test.ts` lists every role against every action, and
asks both the permission module and the running application, with the expected answers written out by hand; and
`apps/server/src/test/cross-workspace.test.ts` calls every authenticated endpoint with ids and sessions of another
workspace. A test fails when a route exists without a case in `apps/server/src/test/endpoints.ts`, so a new endpoint
cannot ship without its permission rows. The integrator API has the same two guards in
`apps/server/src/v1/permissions.test.ts`: a table of every `/api/v1` route against eight kinds of caller (a team the
account is listed in, one it is not, another workspace, a revoked token, a deactivated account, no token, a cookie
only, garbage) with a coverage test, a valid token sent to every endpoint of the cookie API (always 401), and one test
for each place a service account could have slipped into a rule written for people. See
[CONTRIBUTING.md](../CONTRIBUTING.md) before adding a new kind of object.
