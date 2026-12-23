# Operations

What has been exercised on the build machine is said so; the rest is untested.

## What holds data

| Path | Content |
|---|---|
| `.data\postgres` | The database: accounts, ledger, usage, settings |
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

- `CREDENTIALS_ENCRYPTION_KEY` encrypts stored provider credentials. To rotate it: put the old value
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

## Deployment checklist

Nothing has been deployed. Before putting this in front of real users:

- [ ] Create a way to bootstrap the first operator in live mode (none exists).
- [ ] Set `MUXAI_MODE=live` and `NODE_ENV=production`; start from an empty database, never from demo data.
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
