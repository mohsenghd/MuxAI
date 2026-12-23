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

The Redis-compatible server holds only counters and short-lived caches.

## Backup

Stop everything, then copy the files. A copy taken while PostgreSQL runs is not a valid backup.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1 -Services
# then copy .data, storage and .env to a safe place
```

Keep `.env` with the backup: without its keys stored provider credentials cannot be decrypted.
Restoring from such a copy has **not** been exercised.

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

Every minute the worker releases expired holds of requests that were never sent to a provider and
sets aside the others, because a provider may have charged for them. Those appear under
**Financial Reports** for the operator, who either settles them with the usage from the provider's
console or releases them, giving a reason. The same page lists usage whose supplier cost is still
unknown. So keep the worker running.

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

## Deployment checklist

Nothing has been deployed. Before putting this in front of real users:

- [ ] Set `MUXAI_MODE=live` and `NODE_ENV=production`; start from an empty database, never from demo data.
- [ ] Create the first operator: `pnpm operator:create --email <address>` (see above).
- [ ] Generate new `API_KEY_PEPPER`, `CREDENTIALS_ENCRYPTION_KEY` and database password. The API
      refuses weak or placeholder values in production.
- [ ] Serve web and API over HTTPS behind a reverse proxy; do not expose PostgreSQL or Redis.
- [ ] Decide how invitation and password links reach people: no e-mail is sent.
- [ ] Set the real seller and payee details, exchange rate and tax under **Platform settings**.
- [ ] Test each provider with a real key and a spending limit in the vendor's console.
- [ ] Set up backups and rehearse a restore.
- [ ] Build and run the Docker setup (never run yet), and run CI (never run yet).
- [ ] Load test on the target hardware.
- [ ] Get a security review and legal and tax review.
