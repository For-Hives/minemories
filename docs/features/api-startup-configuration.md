# Configuration checked at API startup

In production, the API checks its configuration before opening SQLite, migrating tables or
listening for requests. Railpack starts it explicitly with `NODE_ENV=production`.
In development, use `bun api:dev` with the variables from `.env.example`
replaced by your own secrets.

In every environment, `BETTER_AUTH_SECRET` and `PAIRING_PEPPER` are
required, distinct, and at least thirty-two characters long after trimming
leading and trailing whitespace.
The example's `replace-with-…` values are rejected. No secret is generated
or replaced at startup; errors name the variable without echoing its
value. `PAIRING_PEPPER` no longer falls back to the authentication secret.

In production, the additional checks are:

- `BETTER_AUTH_URL` and every origin in `WEB_ORIGIN` are explicit HTTPS URLs,
  without credentials, query or fragment. Origins contain no path.
  They are normalized for CORS and Better Auth, including case, the default
  HTTPS port and the trailing slash. No implicit wildcard is added.
- `API_PORT` is an integer from 1 to 65535, defaulting to 3001.
- `DATABASE_PATH` and `UPLOADS_PATH` are explicit and absolute. The operator must
  mount their persistent volumes: checking a path does not prove that the
  host keeps its content after a redeploy.
- The driver is `s3` by default, or explicitly `filesystem`. With S3, the
  HTTP/HTTPS endpoint without a path, both credentials, the bucket and the region are
  required; the local Garage fixture credentials are rejected.
  HTTP is still accepted for Garage on the deployment's internal network.
  With filesystem, `LOCAL_OBJECTS_PATH` must be explicit, absolute and persistent.
- Addresses in `TRUSTED_PROXY_IPS`, if present, are exact IPv4/IPv6 addresses.
  This does not remotely verify that the proxy is configured correctly.

Optional in every environment: `GITHUB_TOKEN` (a read-only token, never logged) only raises the GitHub
rate limit of `GET /api/roadmap`, which reads public issues labelled `roadmap` and works without it.

Optional in every environment: `GITHUB_WEBHOOK_SECRET` (never logged, nor the payloads or signatures it checks)
turns on `POST /api/github/webhook`, which GitHub calls on issue, label, milestone, `mod-v*` tag and release
events so `/roadmap` changes right away. Without it the route answers 404 and the roadmap refreshes every 10
minutes; with it the timed refresh only covers missed deliveries (every 30 minutes). Pair it with `GITHUB_TOKEN`,
since every burst of deliveries re-reads the roadmap issues from GitHub. Setup:
[Set up the GitHub webhook](discord-sync.md#set-up-the-github-webhook).

Before redeploying, set these variables following
[the Coolify guide](coolify-railpack.md). Keep existing secrets when they
pass the checks: changing them invalidates sessions or paired
devices. If an older installation relied on the pepper falling back to the
authentication secret, setting a distinct pepper requires pairing the mods
again. Local captures and already stored memories are kept.

Configured startup and the rejection of invalid configurations are exercised
in real Bun processes, with a temporary database and no access to production data
or secrets. The health check is `GET /healthz`. See [Shutdown](#shutdown) for SIGINT and SIGTERM.

These validations are not an audit of the production infrastructure.
Direct access to the API port, bucket permissions, backups, persistent
mounts and secret rotation are still tracked in [issue #66](https://github.com/For-Hives/minemories/issues/66).

## Shutdown

On a redeploy, Coolify starts the new container, waits 5 seconds, sends SIGTERM to the old one and kills it
30 seconds later. The proxy only drops the old container once it has exited, so until then it still gets
about half of the requests.

On SIGINT or SIGTERM the API stops its maintenance work and keeps answering while a request is running. It
exits with code 0 as soon as none is left, the password reset emails are handed to Resend (their request is
answered before) and the last bytes have reached the proxy (`unsent-bytes.ts`: a stopped container loses its
network, and what the kernel still holds with it). After 25 seconds it exits
anyway. SQLite is closed in both cases.

A request cut at 25 seconds leaves nothing half written: the offset of a chunk is only recorded once the file
is synced, and a capture only appears after its storage is complete. The mod sends the chunk or the completion
again. `shutdown.test.ts` runs these cases with the start command of `railpack.api.json`.
