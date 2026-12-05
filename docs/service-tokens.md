# Service accounts and tokens

An external system (an integrator) that reads and writes issues through the API does not sign in as a person. It holds a
**service token** that belongs to a **service account**. This page shows how to make both, rotate a token, revoke it,
and what a token can and cannot do. The rules behind it are in [permissions.md](permissions.md#service-accounts).

## What you get

- A **service account** has a name and a list of teams (1 to 10 when it is made). It is a guest of those teams: it reads
  every issue there, creates issues, and edits or archives only the issues it created. It never signs in and is never
  an assignee, a subscriber or a mention.
- A **token** is the secret the integrator sends. One account holds several tokens (at most 20 that are not revoked),
  which is what makes rotation possible without downtime. Each token has its own request limit per minute.
- Only an owner or an admin of the workspace can make accounts and tokens. The operator of the instance can do the same
  from a shell.

A token is not a session. It works on `/api/v1` and nowhere else, and a session cookie does not work there.

## The token

A token looks like `trch_` followed by 43 characters (letters, digits, `-` and `_`), 48 in all. It is 256 random bits.

- **It is shown once**, in the answer that makes it. Torch keeps only its SHA-256, so nobody, an administrator included,
  can read it again. If it is lost, make a new one and revoke the old one.
- The list shows its **prefix** (the first 11 characters, `trch_` and six more), its name, its limit, when it was made,
  when it was last used (updated at most once a minute) and when it was revoked.
- **Send it in the `Authorization` header only**: `Authorization: Bearer <token>`. Never put it in a URL or a query
  string (they end up in logs, browser history and proxies), a log line, an issue or a screenshot.
- **Secret scanners know the shape.** The repository's scanner configuration (`.gitleaks.toml`) has a rule,
  `torch-service-token`, that flags `trch_` followed by 43 characters. Keep the token in a secret store or an environment
  variable of the integrator. A token committed by mistake is a leaked token: revoke it at once.

## Make an account and a token

### From the command line (the operator of the instance)

Run these in `apps/server` (or with `pnpm --filter @torch/server`). Shell access to the instance is the authority, as for
`bootstrap`: nothing is asked of a signed-in person, and the audit log records no acting member. Use `--silent` so pnpm
adds no lines of its own to the output.

```bash
pnpm --silent --filter @torch/server service-token create-account \
  --workspace <slug> --name "Billing sync" --teams ENG,OPS

pnpm --silent --filter @torch/server service-token create-token \
  --workspace <slug> --account <handle> --name "Production" [--rate-limit 300]

pnpm --silent --filter @torch/server service-token list --workspace <slug>

pnpm --silent --filter @torch/server service-token revoke \
  --workspace <slug> --account <handle> --token <prefix>
```

- `create-account` prints one line with the account's handle (`svc-` and eight hex characters) and its id.
- `create-token` prints **the secret as the only line on stdout**, so `TOKEN=$(pnpm --silent ... create-token ...)`
  captures it. Everything else it says (the prefix, a reminder that the secret is shown once) goes to stderr.
- `revoke` takes the 11-character prefix that `list` shows. It refuses anything longer, so a whole secret pasted by
  mistake is neither accepted nor echoed. Revoking twice is fine and keeps the first time.
- A failure you can fix is one line on stderr and exit code 1. Any other failure prints only its name and code.

### Over the API (an owner or an admin, signed in)

These routes use the session cookie like every other administrative route, so a write needs the `Origin` header of the
application. Every answer, an error too, is `Cache-Control: no-store`.

| Request                                                    | Body                                   | Answer                          |
| ---------------------------------------------------------- | -------------------------------------- | ------------------------------- |
| `GET /api/w/<workspace>/service-accounts`                  |                                        | `{ accounts }`                  |
| `POST /api/w/<workspace>/service-accounts`                 | `{ name, teamIds }`                    | 201 `{ account }`               |
| `PUT /api/w/<workspace>/service-accounts/<id>/teams`       | `{ teamIds }` (the whole list)         | `{ account }`                   |
| `POST /api/w/<workspace>/service-accounts/<id>/tokens`     | `{ name, rateLimitPerMinute? }`        | 201 `{ token, secret }`         |
| `DELETE /api/w/<workspace>/service-accounts/<id>/tokens/<tokenId>` |                               | `{ token }`                     |
| `POST /api/w/<workspace>/service-accounts/<id>/deactivate` |                                        | `{ account }`                   |

`secret` is in the answer that makes the token and in no other answer. An account is
`{ id, name, handle, teamIds, createdAt, deactivatedAt, tokens }`; a token is
`{ id, name, prefix, rateLimitPerMinute, createdAt, lastUsedAt, revokedAt }`. Neither ever holds the hash.

Limits and refusals:

- `rateLimitPerMinute` is a whole number from 1 to 6000 and defaults to 300. It is chosen when the token is made.
- A team you cannot see (a private team you are not in), an unknown team and a team of another workspace answer the
  same 404 `not_found`. To list a private team, join it first (an owner or admin may add themselves to any team; it is
  audited).
- Changing the teams of an account replaces its list for the teams you can see. A team you cannot see that is already on
  the account stays, and is not shown to you.
- An account that is deactivated, or already holds 20 tokens that are not revoked, answers 400 `invalid_input` to a new
  token.
- A name is 1 to 80 characters.

## Rotate a token

Rotation has no downtime because the issues belong to the account, not to the token:

1. Make a new token for the same account.
2. Put it in the integrator's secret store and let the integrator use it.
3. Revoke the old token. Requests that still carry it answer 401 from the next one.

## Revoke, deactivate, change the teams

- **Revoke** one token: it stops working on the next request. Its row stays, with the time it was revoked.
- **Deactivate** an account: every token of it stops working on the next request. An account is not reactivated; make a
  new one. The issues it created keep their creator.
- **Change the teams**: the next request of every token of the account sees the new list. Removing a team removes that
  team's issues from what the account reads, at once. An account with no team is allowed: its tokens work and see
  nothing.

## Using a token

`GET /api/v1/me` answers who the token is: the account, the workspace, the teams it is listed in and the token itself
(never its hash or secret). It is the way to check a token before building on it.

```bash
curl -s -H "Authorization: Bearer $TOKEN" https://<your-instance>/api/v1/me
```

Every answer under `/api/v1` is JSON with `Cache-Control: no-store`, and every refusal has the same shape,
`{ "error": "<code>", "message": "<text>" }`:

| Status | Meaning                                                                                                   |
| ------ | --------------------------------------------------------------------------------------------------------- |
| 401    | No token, a malformed one, an unknown one, a revoked one, or one whose account is deactivated. The answer is the same for all of them, with `WWW-Authenticate: Bearer`. |
| 404    | No such route, or a method the route does not take.                                                         |
| 413    | The body is too large (16 KiB; 512 KiB for writing an issue).                                               |
| 429    | The token went over its limit for the minute. `Retry-After` says how many seconds to wait.                  |

The limit is counted per token, in the memory of the server process, so a restart resets it.

## Operating it

- **Failed attempts are not limited by the application.** A request with a wrong token costs one indexed read, and a limit
  by address would also lock a new token out during a rotation while the old one keeps retrying. Put a request limit in
  front of the instance (the reverse proxy) for the `/api/v1` paths.
- **Nothing here needs a new environment variable.**
- **A restored backup brings the tokens back as they were when it was taken**, including ones revoked since. Check the list after a restore and revoke again what should stay revoked.
