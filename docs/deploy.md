# Deploying Torch: requirements

> Torch is pre-v1. This page lists what an installation needs before you start (database, machine, network, backups,
> health checks). Images, a production Compose file and the upgrade steps come with the full deploy guide later.

A Torch instance runs the Torch server (Node), a sync service (ElectricSQL, see [ADR 0001](adr/0001-sync-engine.md))
and PostgreSQL, and uses S3-compatible storage for attachments and an SMTP server for the sign-in emails. The browser
only talks to the Torch server; the sync service and the database are never exposed.

## 1. Requirements

- **PostgreSQL 17 or newer**, with `wal_level=logical`. The sync service reads the write-ahead log, so this is not
  optional and there is no degraded mode without it. Version 17 is the first with `transaction_timeout`, which the
  server sets on every connection to keep transactions shorter than the settle window of the issue list
  ([API](api/issues.md#list-and-poll)); an older server refuses the connection and `/health/db` reports
  `PostgreSQL 17 or newer is required`.
- **A role with the `REPLICATION` privilege** (or a superuser) for the sync service. Create it with
  `ALTER ROLE <name> WITH REPLICATION`. On Amazon RDS and Aurora the privilege comes from the `rds_replication` role
  (`GRANT rds_replication TO <name>`), and `wal_level` is set with the parameter `rds.logical_replication=1`, which
  needs a restart.
- **A direct connection for the sync service**: no transaction-mode pooler between it and PostgreSQL. Most connection
  poolers do not support logical replication (PgBouncer does from version 1.23, with its own settings), so connect to the
  database itself.
- **The server's role** (the `DATABASE_URL` of the Torch server) is the one `/health/db` inspects. If the sync service
  connects as a different role, give both the privilege, or check the sync side with `/health/sync` (section 6).
- **The `pg_trgm` extension.** Issue search uses trigram matching for typos, so the migration runs
  `CREATE EXTENSION IF NOT EXISTS pg_trgm`. The extension ships with PostgreSQL and is trusted from version 13, so the
  owner of the database can create it. A host that forbids it makes the migration fail with that statement named; enable
  the extension from the provider's console first (on Amazon RDS and Aurora, Google Cloud SQL, Supabase and Neon it is
  one click or one statement), then run the migration again.
- **A quiet period for the first search migration.** `CREATE INDEX` on `issue` holds a write lock on the table while it
  builds (migrations run in a transaction, so the build cannot be concurrent). It is a few seconds for thousands of
  issues; on an instance that already holds a large number, run `pnpm --filter @torch/server db:migrate` when nobody is
  writing.
- **The sync settings of the Torch server:** `ELECTRIC_URL` (where the server reaches the sync service, on a private
  network) and `ELECTRIC_SECRET` (a long random value, the same on both sides, never sent to a browser). The
  [`.env.example`](../.env.example) file lists every variable. A production instance sets both: live sync is essential.

Managed PostgreSQL works when the provider allows logical replication and a role with the privilege above. The providers
that the sync service's documentation lists (Supabase, Neon, Amazon RDS and Aurora, Google Cloud SQL and AlloyDB,
DigitalOcean, Crunchy) are named in [ADR 0002](adr/0002-database-portability.md).

## 2. MySQL-only hosts

Torch runs on PostgreSQL only. It is not a missing feature: the sync service reads the PostgreSQL log, and a second
database engine would double the test surface of a schema whose isolation depends on engine-specific locking. The reasons
are in [ADR 0002](adr/0002-database-portability.md).

A host that can run containers can run PostgreSQL next to the other services in the same Compose file. A host that cannot
run containers cannot run the sync service either, and needs a managed PostgreSQL elsewhere. A port to MySQL maintained
outside this repository is welcome under the licence; the maintainers do not support one.

## 3. Machine sizes

| Size | CPU and memory | For |
|---|---|---|
| Minimum | 2 vCPU, 2 GB | a small team |
| Recommended | 2 vCPU, 4 GB | most teams |
| Large | 4 vCPU, 8 GB | 200 signed-in sessions, 100,000 issues (the sizing target) |

1 GB is not supported: the Torch server, the sync service and PostgreSQL alone need 700 to 900 MiB, before the
operating system and the container runtime. The figures come from [ADR 0003](adr/0003-implementation-language.md).

What grows with use: the sync service's memory with the number of open shapes (a shape is a live subscription to a
subset of the data), PostgreSQL's memory and disk with the number of issues, and disk with attachments and with the write-ahead log
(section 5).

## 4. Network

- **Base URL:** the public address of the web app is `APP_URL`. Links in emails and sign-in callbacks are built from it.
- **TLS** ends at a reverse proxy in front of the Torch server. Set `TRUST_PROXY=true` only when that proxy is the only
  way in, because the client address is then read from `x-forwarded-for`.
- **HTTP/2 and compression (brotli or gzip) at the proxy are required.** Live sync keeps several requests open at once,
  and a browser allows only six HTTP/1.1 connections per origin ([ADR 0001](adr/0001-sync-engine.md), consequence 4).
  The proxy must not buffer responses and must let a request stay open for a long time: live sync uses long polling.
- Only the proxy is reachable from outside. PostgreSQL, the sync service and the storage console stay on a private network.
- **Route these paths to the Torch server as well as `/api`:** `/mcp`, `/oauth/` and the two documents
  `/.well-known/oauth-protected-resource` (with or without the `/mcp` suffix) and `/.well-known/oauth-authorization-server`.
  `/mcp/companion.tgz` is the local companion people install ([mcp.md](mcp.md#local-companion)): `pnpm build` writes it
  beside the server bundle, keep it there. The proxy must not buffer `/mcp` (long answers are streamed). Keep the `Authorization` header and the query strings of
  `/oauth/*` out of the access log: an authorization request carries the client's identifiers and a one-time `state`.

## 5. Backups

- A nightly `pg_dump --format=custom` of the Torch database, or the provider's snapshots, stored somewhere other than the
  database host. Add WAL archiving if you need to restore to a point in time.
- **The replication slot keeps WAL while the sync service is stopped.** The sync service creates a slot
  (`electric_slot_default` unless you changed it) and PostgreSQL holds on to every log segment that slot has not read. A
  sync service that stays down for days fills the disk. Watch the disk, and how much WAL the slot holds:
  `select slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) as wal_held from pg_replication_slots`.
  When you decommission an instance, drop the slot
  (`select pg_drop_replication_slot('electric_slot_default')`) and the publication
  (`drop publication electric_publication_default`), or the slot keeps holding WAL on a database you still run.
- **Restore drill**, once before you rely on the backups and after a major change: restore the latest dump into a scratch
  database (`pg_restore --dbname <scratch> --no-owner <file>`), start a throw-away instance against it with its own sync
  service, open `/health`, `/health/db` and `/health/sync`, sign in, and open a few issues. Then delete the scratch
  instance and its slot. A backup that was never restored is a guess.

## 6. Health checks

The three endpoints need no sign-in and never include a connection string, a host name, a password or the sync secret in
an answer; the detail of a failure goes to the server log.

| Endpoint | Answers | When it is not 200 |
|---|---|---|
| `GET /health` | `{"status":"ok"}`: the Torch process is up. It checks no dependency, so it suits a liveness probe. | The process is down. |
| `GET /health/db` | `{"status":"ok","walLevel":"logical","replication":true}` | 503 with `{"status":"error","reason":"..."}`. See below. |
| `GET /health/sync` | `{"status":"ok"}`, or `{"status":"disabled"}` when `ELECTRIC_URL` is empty (sync is off). | 503 with a reason. See below. |

`/health/db` reasons and fixes:

- `DATABASE_URL is not set`: set it.
- `cannot reach the database`: check the address, the credentials and the network; the server log has the driver's message.
- `wal_level is "replica"`: run `ALTER SYSTEM SET wal_level = logical`, then restart PostgreSQL (a reload is not enough),
  or set the provider's parameter (section 1).
- `role "<name>" lacks the REPLICATION privilege ...`: run `ALTER ROLE <name> WITH REPLICATION` (on Amazon RDS and
  Aurora, `GRANT rds_replication TO <name>`), or point the sync service at a role that has it.

`/health/sync` asks the sync service for its state and gives up after 2 seconds. Reasons and fixes:

- `sync service is not replicating yet (starting)`: normal for a few seconds after a start. If it lasts, read the sync
  service's log.
- `sync service is not replicating yet (waiting)`: usually it has not got the replication slot, or cannot reach PostgreSQL. Check
  `/health/db` first, then that no second sync service uses the same slot.
- `sync service is unreachable`, `sync service did not answer within 2 seconds`, `sync service answered HTTP <code>`:
  `ELECTRIC_URL` is wrong, or the service is down or overloaded.

Use `/health` for liveness and both of the others for readiness. They are cheap, but they are not a monitor: alert on the
WAL the replication slot holds and on the disk as well (section 5).

## 7. A dedicated instance for one organisation

Torch is white label: one instance per deployer, with its own database, brand file (`BRAND_CONFIG_PATH`) and domain.
Nothing is shared between instances. A system that calls the Torch API from outside, such as an internal tool or another
company's platform, needs from the operator:

- the base URL of the instance (`APP_URL`) and a certificate that is valid for that name (TLS is not optional);
- a token for the API: make a service account and a token ([service-tokens.md](service-tokens.md)), and read
  section 9 below;
- the health endpoints, reachable from where the system runs, to know whether the instance is ready;
- the backups of section 5, with a restore that has been tried.

## 8. Attachment storage

Attachments go to S3-compatible object storage, straight from the browser: the Torch server presigns each upload and
signs each download, and never carries the file. Without `S3_ENDPOINT` the server starts with attachments off (it logs
`attachments are off`) and the attachment calls answer 503 `storage_unavailable`.

- **Variables:** `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (all four, or the server
  refuses to start and names the missing one); optional `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_PUBLIC_ENDPOINT` and
  `ATTACHMENT_MAX_BYTES`. See [`.env.example`](../.env.example).
- **The bucket is private.** Nothing in it is ever served without a signed URL; do not enable public reads or a website
  endpoint. Use a key that can read, write and delete in that bucket only.
- **The browser must reach the storage.** Uploads and downloads go from the browser to the storage address. When the
  storage sits on a private network, publish it under its own name behind the proxy and set `S3_PUBLIC_ENDPOINT` to that
  address (with TLS): signed requests are valid for the host they were signed for.
- **Run `pnpm --filter @torch/server storage:setup` once.** It creates the bucket when it is missing, applies the CORS
  rules for `APP_URL` (POST, PUT, GET and HEAD from that origin, nobody else) and the lifecycle rules below. It is safe
  to run again. A managed service that does not accept CORS or lifecycle rules through the API needs the same rule sets
  in its console: for CORS the one origin of `APP_URL`, methods POST, PUT, GET and HEAD, any header.
- **Lifecycle:** the browser uploads to a staging key under `uploads/`; the server copies a checked file to its own key
  (`workspaces/<workspace>/attachments/<id>`) and removes the staged one. Uploads that were started and never finished
  leave a row the server deletes after 24 hours, together with its objects. Two bucket rules cover what the server
  cannot see, and `storage:setup` applies both: **expire every object under the `uploads/` prefix after 1 day** (a signed
  upload request can be used again until it expires, so a staged object can come back after it was removed), and abort
  incomplete multipart uploads after 1 day. On a service where you set them by hand, use a prefix filter `uploads/`
  (not a wildcard) for the first rule.
- **Back up the bucket** with the database: a restored database whose files are gone shows attachments that cannot be
  opened. Use the provider's versioning or replication, or copy the bucket on the schedule of the database dump.
- **Limits:** 25 MiB per file, 50 files per issue, a fixed list of types (images, PDF, text, CSV, Markdown, JSON, zip and
  Office files). SVG and HTML are never accepted.

### Handoff files

Handoffs carry files of any type through the same storage and bucket: they are stored as `application/octet-stream`,
downloaded only (never shown inside a page) and never served without a signed URL. Nothing to add to the bucket rules:
the CORS rule above already allows POST and GET from the app origin, and the `uploads/` expiry covers handoff staging
too. A verified file is copied to `workspaces/<workspace>/handoffs/<id>`.

- **Two new variables:** `HANDOFF_MAX_FILE_BYTES` (default 100 MiB) and `HANDOFF_MAX_TOTAL_BYTES` (default 1 GiB, the
  most one handoff may carry and the most one person may keep staged). Both are whole numbers of bytes from 1 to
  5 GiB, the most one presigned upload can carry; the file limit must not exceed the total. A wrong value stops the
  server at startup and names the variable. Set them in production if the defaults do not suit you.
- **Download links live 10 minutes.** A link is minted when a recipient asks for a file, is never stored and is not
  logged.
- **Unfinished uploads** leave a row the server deletes after 24 hours with their objects, like attachments.

## 9. An external system calling the API

The integrator API ([api/v1.md](api/v1.md)) is on the same address as the web app, under `/api/v1`. What the operator
sets up for it:

- **Bearer tokens only, no browser access.** The API reads `Authorization: Bearer` and nothing else, and sends no CORS
  headers: it is for servers, not for a page running in somebody's browser. Do not add CORS rules to the proxy for it.
- **TLS and HTTP/2 at the proxy**, as in section 4. A token travels in every request: never serve `/api/v1` over plain
  HTTP.
- **Unauthenticated floods are the proxy's to limit.** The server limits each valid token (300 requests a minute unless
  the token says otherwise) and does not limit wrong tokens: a token with the wrong shape costs nothing, and a
  well-formed wrong one costs one indexed read. A limit by address would also lock a new token out during a rotation
  while the old one keeps retrying. Put a rate limit on `/api/v1` at the proxy.
- **Keep addresses and tokens out of the access log.** `GET /api/v1/members?email=` carries an email address in the
  query string, so a reverse proxy logs it with the request line. Drop or mask the query string for `/api/v1/members` in
  the access log format (and in any log shipper). The `Authorization` header must not be logged either; the server logs
  neither.
- **Backups include the feed.** The `event` and `event_sequence` tables are part of the database dump (section 5). A
  restore keeps every cursor valid: a restore older than an integrator's cursor hands it numbers it has already seen
  (events twice, never a gap), which the documentation tells integrators to expect.
- **Events are kept 90 days.** The housekeeping job (every six hours) removes the older ones in batches and records how
  far it got; a cursor older than that answers 410 and the integrator reads the issues again to start over.
- **Tokens are made through the administrative routes by an owner or admin, or from a shell with the `service-token`
  command** (see [service-tokens.md](service-tokens.md)); there is no settings screen for them yet.
  Nothing here needs a new environment variable.

### Connected clients (`/mcp` and `/oauth`)

Clients that speak the Model Context Protocol can connect to `<APP_URL>/mcp` and act as one person in one workspace.
Three variables control it, all optional:

- `MCP_ENABLED` (default `true`): `false` makes `/mcp`, `/oauth/*` and the two metadata documents answer 404.
- `OAUTH_SIGNING_KEY`: base64url, at least 32 bytes (`openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`). Without it
  `/oauth/*` and the metadata documents answer 404, and `/mcp` still accepts personal tokens. Keep it in the secret
  store, never in the repository.
- `MCP_ALLOWED_ORIGINS` (default empty): comma-separated origins (`https://app.example.test`, no path). A request to `/mcp`
  that carries an `Origin` header is refused unless the origin is listed; clients that are not web pages send none.

**Rotating `OAUTH_SIGNING_KEY`** disconnects every client that registered dynamically: their client identifiers are sealed
with the key and no longer resolve, so those connections fail at the next refresh and the people reconnect. Clients that
publish a metadata document at an `https` address, and personal tokens, are not affected. Rotate at once if the key
leaks; otherwise rotate when it suits you, and expect the reconnections.

### Moving a workspace in from another tool (`SECRETS_KEY`)

The import reads the other tool with a key an administrator types in. While the import runs, that key is kept in the
database, sealed (AES-256-GCM, with a key derived from `SECRETS_KEY` and bound to that one connection), and removed when
the import ends, when the connection is dropped and 24 hours after it was typed, whichever comes first. It is never
shown again and never written to a log.

- `SECRETS_KEY`: base64url, at least 32 bytes (`openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`). Keep it in the
  secret store, never in the repository, and do not reuse `OAUTH_SIGNING_KEY`. Without it the import is off: its routes
  answer 404 and the screen says why. A value that is too short or not base64url stops the server at startup, and the
  message names the variable, not the value.
- **Losing or changing it costs nothing that lasts:** a key that was sealed with the old value no longer opens, and the
  administrator types the other tool's key again. Nothing else is encrypted with it.
- `IMPORT_MAX_FILE_BYTES` (default 524288000, 500 MiB) and `IMPORT_MAX_TOTAL_BYTES` (default 53687091200, 50 GiB): the
  largest file one import copies and the most one run copies in all. Whole numbers of bytes; the file limit must not
  exceed the total.
- **Disk and temporary space.** The files of an import are fetched one by one to a temporary file on the server, put in the
  storage, and the temporary file is removed. Four files are in flight at a time, so the server needs free space in its
  temporary folder (`TMPDIR`, usually `/tmp`) for four files of up to `IMPORT_MAX_FILE_BYTES` each, and the storage needs
  room for every file of the run (up to `IMPORT_MAX_TOTAL_BYTES`; a file that appears in two texts is stored twice, once
  per text). A folder a crashed server left behind (`import-files-*`, older than a day) is removed when the next import
  copies files. A full temporary disk stops the copying with one line in the report and leaves the files that were not
  copied as they were; the next import tries them again.
- **Certificates.** The other tool's file host is reached over HTTPS and its certificate is always verified, whatever
  `NODE_TLS_REJECT_UNAUTHORIZED` says: the key is sent to it.
- **Certificate checks must be on.** With `NODE_TLS_REJECT_UNAUTHORIZED=0` every HTTPS request of the server accepts any
  certificate, the one that carries the key included. While that variable is `0` the import refuses to check a key or to
  start a run (the answer says why), the runner takes up no run, and the server says so once when it starts. To trust an
  internal certificate authority, give its certificate through `NODE_EXTRA_CA_CERTS` instead.
- **Runs live in the server process.** A run is worked on by one server at a time and survives a restart: the step in
  progress is told to stop (it has 10 seconds), and the run is taken up again from the last place it saved, by this server
  or another, once its 60-second hold has lapsed. Keep the clocks of servers that share a database in step (NTP). A run
  that cannot reach the other tool or the database waits five minutes and tries again, five times; a refused or expired key
  pauses it until a key of the same organization is typed.

**Doing a move.** [Moving a workspace from Linear](import.md) has the steps, who will see what, and the list to tick
before the first real import; back up the database and the file storage and restore them once before it, since a backup is
the only way back. While an import runs, run **one** server process (publishing a team ends the open sync requests of the
process that publishes it), kept up by its supervisor. A machine of the recommended size (4 GB) is enough. The server's
role must own the tables (run the migrations with the same `DATABASE_URL`): a first import runs `ANALYZE` on what it
fills, and without ownership PostgreSQL skips it with a warning and the import can be many times slower.

**Going back from the import tables.** Migration 0018 only adds: five tables (`import_connection`, `import_run`,
`import_item`, `import_note`, `embedded_file`) and two nullable columns (`external_ref.base`, `team.moving_from`). It
changes no existing row, so the previous version of the server runs on the new schema as it is. To go back, revert the
release; to switch the feature off without a deploy, unset `SECRETS_KEY` and restart. Two things to know if the code goes
back while a team is being moved: the older code does not read `team.moving_from`, so new issues would be possible in that
team again (and the next import could meet a number that is already taken), and the files a text refers to as `embed:`
show as plain text. Taking the tables and the columns out is a manual step, done by the person who runs the instance after
a backup of the database; it is not scripted and no statement for it is given here.

## 10. Notification email

Handoffs, nudges, mentions, assignments and followed changes can also arrive by email. Each person chooses which kinds
they get (the notification preferences, `GET`/`PUT /api/w/<workspace>/notification-preferences`; the settings page
comes with the web Inbox); handoff received, nudge, mention and assignment are on until they say otherwise,
followed changes and "handoff finished" are off.

- **Nothing new to set.** The mail goes out through the server's own SMTP connection and brand sender: `SMTP_URL` decides
  where it goes, `APP_URL` is the address every link starts with (it is never read from a request), and the sender name
  and address are the brand's (`emailSenderName`, `emailSenderAddress` of the brand file). Without `SMTP_URL` the server
  says `notification email is off` at startup and the queued mail waits; it goes out once `SMTP_URL` is set. Note that
  without `SMTP_URL` sign-in is off too.
- **Turning it on in production:** set `SMTP_URL` (with credentials, `smtps://` or `smtp://user:pass@host:587` as your
  provider asks), set `APP_URL` to the public address, and send from a domain you control with SPF and DKIM set up for
  the brand's sender address. Restart the server.
- **What a mail says.** The sender, the title, the sender's one-line message (handoffs) and a link; for an issue its
  identifier, title and the person who acted. Never a handoff body, a file name or a comment text. The mail is written
  when it is sent, in the language and to the address the person has at that moment, and only if they can still see the
  thing it is about; a deactivated person, a withdrawn or canceled handoff or a lost team gets nothing.
- **A handoff sends nothing before its 60 second window closes**, and nothing at all when the sender takes it back.
- **A failed send is retried** after 1, 5, 30 and 120 minutes, then given up (five attempts); a handoff never fails
  because of its mail. The server logs counts only (`email: 3 sent, 1 failed, 2 retried`), never an address or a title.
  The queue is the `email_outbox` table (one row per notification, no address or text in it); rows stay for the record.
- **Several server processes** may run: each takes its own rows, so a mail is sent once. If a process dies in the middle
  of a send, that one mail can be sent a second time after five minutes (delivery is at least once).
- **Rolling back** is safe: the earlier version ignores the table. Mail already queued is sent when the version that has
  the dispatcher runs again; to stop mail without rolling back, switch the kinds off in the preferences of the people
  concerned, or remove `SMTP_URL` (which also turns sign-in off).

## 11. Cycles

Teams can run automatic cycles (weekly or longer windows of planned work). A scheduler inside the server starts and closes
them once a minute and moves the unfinished issues on; how it plans, what rolls over and its limits are in
[cycles](cycles.md).

- **Nothing new to set.** There is no environment variable and no extra process: every server process runs the scheduler,
  and any number of them may run (a team is handled by one at a time, and handling it twice changes nothing). The logs say
  `cycles: ...` with counts only.
- **A rollover is one transaction** bounded by the database timeouts of the server; a cycle with about 15,000 unfinished
  issues would not finish within them (see the limits in the cycles page).
- **Rolling back** is safe: the earlier version ignores the cycle tables and the columns on issues. The scheduler can be
  stopped by running the earlier version; no data is lost, and the next run of the new version catches up in order.
