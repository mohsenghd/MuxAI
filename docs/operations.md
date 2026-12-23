# Operations

What has been exercised on the build machine is said so; the rest is untested.

## What holds data

| Path | Content |
|---|---|
| `.data\postgres` | The database: accounts, ledger, usage, settings, Studio conversations and documents, batch requests and results until they are deleted |
| `.data\postgres.password` | Password of the local database |
| `storage\` | Uploaded files (payment proofs, Studio attachments) |
| `.env` | Secrets, including the two keys below |
| `.local\` | Generated demo credentials |

The Redis-compatible server holds only counters (such as rate limits) and short-lived caches. It is
not part of the backup and starts empty after a restore.

## Backup and restore

This is a cold copy: everything is stopped, then files are copied. A copy taken while PostgreSQL runs
is **not** a valid backup.

### Back up

1. Stop everything, including PostgreSQL and the Redis-compatible server:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1 -Services
   ```

   If it warns that the data services were left running (another instance uses them), stop that
   instance first and run it again.
2. Copy `.data\postgres`, `.data\postgres.password`, `storage\` and `.env` to a safe place.
3. Start again: `powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1`.

Keep `.env` with the backup: without its keys stored provider credentials cannot be decrypted. The
copy holds secrets and customer data, so protect it like the live system.

### Restore

Everything written after the backup point is lost, **including payments approved since then: the
operator must enter them again from the bank records.** API keys revoked and members removed since
then are active again, so repeat those changes too.

1. Stop everything: `powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1 -Services`.
2. Move the live `.data\postgres`, `storage\` and `.env` aside. Do not delete them until the restored
   system has been checked.
3. Copy the backed-up `.data\postgres`, `.data\postgres.password`, `storage\` and `.env` back to the
   same places.
4. Start without installing or building:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1 -SkipInstall -SkipBuild
   ```

5. Check the ledger and the stack: `powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1`.

### What was exercised

Run once on the build machine (Windows 11, Windows PowerShell 5.1, demo data) on 2026-12-23. The
copy was 373 MB of `.data\postgres`, which also held test databases, and took 9 seconds with the
other items. After the backup one more API request was made, then the copy was restored:

- Row counts of every table and content hashes of the money tables were identical to the backup point.
- The request made after the backup was gone, as expected.
- No migrations were pending, and the demo seed added nothing ("already present 55").
- A session opened before the backup still worked.
- `verify.ps1`: 11 passed, 0 failed; ledger reconciliation found 0 differences.

**Not tested:**

- restoring on a different machine or to a different path;
- logical backups (`pg_dump` style);
- point-in-time recovery;
- restoring only one workspace.

## Logs

The scripts write logs to `.data\logs`. The output of the demo seed run by `start.ps1` is also
appended to `.data\logs\seed.log`, with start and exit markers, so a failed first start can still be
read after a later one succeeds. A second instance (`MUXAI_AGENT`) uses `.data\logs-<name>`.

## Keys

- `CREDENTIALS_ENCRYPTION_KEY` encrypts stored provider credentials and the contents of API batches
  (results are deleted 72 hours after a batch completes, so keep an old key at least that long). To
  rotate it: put the old value
  into `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` (comma separated if there are several), set a new value
  (32 random bytes in base64), and restart. New credentials use the new key; old ones are still
  readable through the previous key. Nothing re-encrypts them automatically: open each provider and
  **Set credentials** again, and only then remove the old key.
- `API_KEY_PEPPER` protects customer API keys and signs download links. Changing it makes **every
  issued API key stop working**. There is no gradual rotation.

## Reconciliation

The ledger check compares every cached balance with the sum of its ledger entries.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1
```

Its first lines name the database it checked, taken from the running stack. A healthy result
includes `reconcile: 0 difference(s)`. The operator can also see the check under
**Financial Reports**. If there is a difference, stop and investigate before taking further
payments; never edit ledger rows.

## Held requests

The credit of a request stays held (reservation status `RECONCILE`) in three cases:

| Reason shown to the customer | What happened |
|---|---|
| `outcome_unknown` | The answer timed out or was cut off before any usage arrived; the provider may have done the work |
| `usage_unknown` | An answer came without a usable token count |
| `interrupted` | The request never reported an end. The worker parks its expired hold; there is no usage record |

Every minute the worker releases expired holds of requests that were never sent to a provider and
parks the others. So keep the worker running.

The operator sees held requests under **Financial Reports** and, for each, either **settles** it with
the usage from the provider's console or **releases** it. Both need a reason, can state the supplier
cost, and cannot be undone. The same page lists usage whose supplier cost is still unknown.

Customers see their holds too: in the usage list (`hold`, and `reviewed` once an operator has decided
the charge), in the usage CSV (`held_usd`, `held_reason`, `reviewed`) and at `GET /api/billing/holds`
with a signed-in session (an admin sees the workspace's, a member their own; API keys get 401). The
held amounts are part of the reserved balance, which also includes requests still running.

## Live mode, first start

Use a new, empty database: a database that has held demo data keeps it.

1. In `.env` set `MUXAI_MODE=live`, and point `DATABASE_URL` at a new database name.
2. Start: `powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1`. It applies the migrations,
   builds, skips the demo data and starts the API, worker and web app. Without the script:
   `pnpm services:start`, `pnpm db:migrate`, `pnpm build`, then start the three processes.
3. Create the first operator: `pnpm operator:create --email <address>`.
4. Sign in with it. Under **Providers**, add a provider and **Set credentials**.
5. Under **Models & Pricing**, add a model and a route to that provider, then publish a customer
   price. Review **Platform settings**.

Run on the build machine, on a private database: migrations creating a new database, the start
script in live mode, the command (the `node` form) and a sign-in through the API. Steps 4 and 5 were
not run with a real provider, and the start without the script was not run as a whole. In live mode
the script ends by saying that no demo accounts exist and how to create the operator.

### The operator command

- `pnpm operator:create --email <address>`, or `node apps/api/dist/create-operator.js --email <address>`.
  No `--` before the flags.
- `--additional` is required when an active operator already exists. An existing e-mail address is
  always refused and that account is not changed.
- The password has at least 10 characters and is read from standard input only. On a terminal it is
  asked twice and not shown; from a pipe or file the first line is used. A password given as an
  argument is refused. Use the prompt for non-ASCII passwords: Windows PowerShell 5.1 can replace
  such characters when piping.
- Exit code 0: created. 1: refused, nothing changed. 2: could not run (configuration or database).
- The account is named "Platform operator" until changed in the profile. An audit entry
  `operator.created` (source `cli`) is written in the same transaction.
- **Limitation:** the hidden prompt is tested with a simulated terminal only. It has not been tried
  by hand in a real Windows console.

## E-mail

`MAIL_DRIVER=none` is the default: nothing is sent. Invitation links are handed over by the inviter or
operator, operators issue password reset links, and demo mode lists links in the development mailbox.
In live mode a self-service "forgot password" request creates no link.

With `MAIL_DRIVER=smtp`, set:

- `SMTP_URL`: `smtp://user:password@host:587` or `smtps://user:password@host:465`, without path or
  parameters. Percent-encode special characters in the login. It holds a password: treat it as a secret.
- `MAIL_FROM`: an address, or `Name <address>`.

A malformed `SMTP_URL` or `MAIL_FROM` stops the start; production also refuses a placeholder password.
A remote `smtp://` server must upgrade with STARTTLS before the login, otherwise nothing is sent; a
server on this machine needs no TLS.

**What is mailed**, in Persian or English: workspace invitations and their resends, first-administrator
invitations by an operator or reseller, operator-issued password resets and self-service resets. The
API then never returns the link, and there is deliberately no way to hand it over instead: whoever
holds it can join as that person or take over the account. The development mailbox receives no new
links.

**Sending** is done by the worker (job `identity.send-mail`), so it must run. A message is tried up to
5 times, waiting 10 seconds, then 1, 5 and 15 minutes; a rejected address fails at once. API and worker
need the same mail settings and the same `API_KEY_PEPPER`: the link token is derived from it, so
changing the pepper also breaks links still waiting to be sent.

**Status** shown to the inviter or operator: queued, accepted by the mail server (this is not
"delivered": bounces are not seen), or failed (address rejected, server unavailable, or no result after
an hour). If the worker stops between sending and recording, the same message can arrive twice.

**Limits:** 5 invitation mails per hour per workspace and address, 200 per hour per sender.

**Tested** against a local SMTP sink only. No real mail server, no real STARTTLS upgrade and no
`smtps://` connection has been tested from this build.

## Behind a reverse proxy

`TRUSTED_PROXY_HOPS` (0 to 5, default 0) is the number of reverse proxies in front of the API that are
trusted to set `X-Forwarded-For`. The client address it yields is used for sign-in and other attempt
limits and in the audit log.

- **0:** the header is ignored and the address is that of the connection. Behind a proxy every client
  then shares the proxy's address, so they share those limits.
- **1 or more:** set it to the exact number of proxies. The API must then be reachable **only through
  them**: a client that can connect directly can choose its own address and evade the limits.

It does not affect the session cookie, whose Secure flag depends on `NODE_ENV` and `WEB_ORIGIN`.
Tested in `apps/api/test/identity/trusted-proxy.test.ts`; not tried with a real proxy.

## Web security headers

The web app sends a Content-Security-Policy, `nosniff`, a referrer policy, `X-Frame-Options: DENY`
and a permissions policy (no camera, microphone or location).

- **Restricted:** scripts, styles, connections and media come from the web app's own origin (and the
  API's where needed); scripts from other origins, `eval` (outside the development server), plugins,
  framing and form targets elsewhere are refused.
- **Not restricted:** inline scripts and inline styles are **allowed**, so the policy does not stop an
  injected inline script.

The API address is compiled into the web build and into the policy. Build with `NEXT_PUBLIC_API_URL`
set to the public API address, and `API_PUBLIC_URL` too if it differs; otherwise the browser blocks
API calls or media previews. `start.ps1` sets both to the port it uses. With Docker both are build
arguments (not tried).

## Provider notifications

Every active platform operator gets an in-app notification when a provider's balance runs low
(`provider.low_balance`), when a provider fails (`provider.unhealthy`) and when it recovers
(`provider.recovered`), with the provider's name (`params.providerName`). The rows belong to no
workspace and are shown only while the user is an operator, with or without an active workspace, on
the `/api/notifications` routes (list, unread count, mark one read, mark all read; signed-in session).
Anyone else without an active workspace gets 403 `NO_ACTIVE_WORKSPACE`.

Each operator gets one notification per episode. A low balance is announced again about every minute
while it lasts: repeats are dropped, a lost event is made up for, and an operator created during the
episode is told at the next run. **Limitation:** a health change is announced once; if the process
dies at that moment it is not repeated. The health page still shows the current status.

## Deployment checklist

Nothing has been deployed. Before putting this in front of real users:

- [ ] Set `MUXAI_MODE=live` and `NODE_ENV=production`; start from an empty database, never from demo data.
- [ ] Create the first operator: `pnpm operator:create --email <address>` (see above).
- [ ] Generate new `API_KEY_PEPPER`, `CREDENTIALS_ENCRYPTION_KEY` and database password. The API
      refuses weak or placeholder values in production.
- [ ] Serve web and API over HTTPS behind a reverse proxy; do not expose PostgreSQL or Redis.
- [ ] Build the web app with the public `NEXT_PUBLIC_API_URL` (and `API_PUBLIC_URL`) and check media
      previews in a browser (see **Web security headers**).
- [ ] Set `TRUSTED_PROXY_HOPS` to the number of proxies and close every other way to reach the API
      (see **Behind a reverse proxy**).
- [ ] Configure and test mail delivery (see **E-mail**), or decide how invitation and password links
      reach people without it.
- [ ] Set the real seller and payee details, exchange rate and tax under **Platform settings**.
- [ ] Test each provider with a real key and a spending limit in the vendor's console.
- [ ] Set up backups and rehearse a restore.
- [ ] Build and run the Docker setup (never run yet), and run CI (never run yet).
- [ ] Load test on the target hardware.
- [ ] Get a security review and legal and tax review.
