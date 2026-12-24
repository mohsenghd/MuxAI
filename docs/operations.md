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

Keep `.env` with the backup: without its keys stored provider and supplier credentials cannot be
decrypted, and supplier keys cannot be compared (see [Lost encryption key](#lost-encryption-key)). The
copy holds secrets and customer data, so protect it like the live system.

### Restore

Everything written after the backup point is lost, **including payments approved since then: the
operator must enter them again from the bank records.** API keys revoked and members removed since
then are active again, so repeat those changes too.

> **Supply comes back as it was at the backup.** An agreement suspended since then is approved again,
> enforcement holds placed since then are gone, counted quota usage is set back and the capacity
> reservations of that moment return. The audit log of the lost period is gone too, so keep a note
> outside the system of suspensions and supplier enforcement decisions.
>
> Before customers can reach the API:
>
> 1. Keep supply routing off: disable routing on the accounts, or close the pools (start the API where
>    customers cannot reach it yet).
> 2. Re-apply every suspension and enforcement hold made since the backup.
> 3. Compare quota usage with each supplier: refresh quota where the supplier reports usage; otherwise
>    wait for the window to reset, or lower the allowance for the current window.
> 4. Only then enable routing.

1. Stop everything: `powershell -ExecutionPolicy Bypass -File .\scripts\stop.ps1 -Services`.
2. Move the live `.data\postgres`, `storage\` and `.env` aside. Do not delete them until the restored
   system has been checked.
3. Copy the backed-up `.data\postgres`, `.data\postgres.password`, `storage\` and `.env` back to the
   same places. A copy of the folder carries the database's statistics with it; for any other way of
   loading data, run [`ANALYZE`](#after-a-restore-upgrade-or-bulk-load-run-analyze) before the next step.
4. Start without installing or building:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\start.ps1 -SkipInstall -SkipBuild
   ```

5. Check the ledger and the stack: `powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1`.
   `supplier account identity` must pass: `could not run` means the restored database and `.env` do
   not belong together.

### After a restore, upgrade or bulk load: run ANALYZE

A database loaded from a dump, or filled in bulk, has no planner statistics until PostgreSQL has
gathered them. Gather them **before the worker runs the month close**: measured without statistics, an
account-month of 50,000 requests took 188 s to close, against 2.7 to 3.9 s with them. The close
transaction may last at most 300 s
(see [Month close after downtime](SUBSCRIPTION_ACCOUNTING.md#month-close-after-downtime)).

Load the data while the application is stopped, run `ANALYZE`, then start the application.

Embedded PostgreSQL (it ships no `psql`), from the repository root; the address is read from `.env` (a `DATABASE_URL` already set in the shell wins):

```powershell
pnpm services:start
node --env-file=.env -e "const{Client}=require('pg');const c=new Client({connectionString:process.env.DATABASE_URL});c.connect().then(()=>c.query('ANALYZE')).then(()=>{console.log('ANALYZE done');return c.end()}).catch(e=>{console.error(e.message);process.exit(1)})"
```

Your own PostgreSQL server, with its client tools (it asks for the password, or reads `PGPASSWORD` or
the password file):

```powershell
psql -h <host> -p <port> -U <user> -d <database> -c "ANALYZE"
```

The embedded command was run on 2026-12-23 (the address set in the shell to a test database, Windows PowerShell 5.1): all 104 tables showed as analyzed afterwards. The `psql` command has not been run: the machine has no `psql`.

### What was exercised

Run once on the build machine (Windows 11, Windows PowerShell 5.1, demo data) on 2026-12-23. The
copy was 373 MB of `.data\postgres`, which also held test databases, and took 9 seconds with the
other items. After the backup one more API request was made, then the copy was restored:

- Row counts of every table and content hashes of the money tables were identical to the backup point.
- The request made after the backup was gone, as expected.
- No migrations were pending, and the demo seed added nothing ("already present 55").
- A session opened before the backup still worked.
- `verify.ps1`: 11 passed, 0 failed; ledger reconciliation found 0 differences.

### Second rehearsal, with the supply data

`node tests/chaos/h10-rehearsal.mjs`, on 2026-12-23, on a private PostgreSQL, Garnet and storage folder
with the demo and synthetic supply data (91 tables, one stored document). It does the file operations
of the steps above itself; it does not run `stop.ps1` or `start.ps1`.

| Step | Time |
|---|---|
| Cold copy of the database folder and storage | 0.4 s |
| Restore of both | 0.5 s |
| Data services up after the restore | 0.6 s |
| API and worker ready after the restore | 4.6 s |

Every table and stored file matched the backup point, the later request was gone, a request was served
through a synthetic supplier account and the document was listed. With a wrong
`CREDENTIALS_ENCRYPTION_KEY` the `inventory` reconciliation ended with exit code 2. All reconciliations
were 0 afterwards. The data is tiny, so the times say nothing about a large database.

**Not tested:**

- restoring on a different machine or to a different path;
- logical backups (`pg_dump` style);
- point-in-time recovery;
- restoring only one workspace.

## Upgrade from Phase 1

The two Phase 2 migrations only add tables and columns. Back up first (above), then run `start.ps1`: it
applies pending migrations before it starts the services. Old API keys, sessions and credentials keep
working with the same `.env`.

An upgrade in place keeps the database's statistics. If the upgrade goes through a dump into another
database, run [`ANALYZE`](#after-a-restore-upgrade-or-bulk-load-run-analyze) after loading it and before
`start.ps1` starts the worker.

Rehearsed on 2026-12-23 on a copy of a Phase 1 database (828 rows in 54 tables, 5 wallets, 162 ledger
legs): `prisma migrate deploy` of both migrations took 3.8 s including making the copy; every Phase 1
table was identical on its Phase 1 columns and no column changed type; all four reconciliations were 0;
the API was ready 2.6 s after start on the upgraded database. The rehearsal ran the migration step
directly, not through `start.ps1`, and covered the database only, not `storage\`. There is no down
migration: to go back, restore the backup.

## Logs

The scripts write logs to `.data\logs`. The output of the demo seed run by `start.ps1` is also
appended to `.data\logs\seed.log`, with start and exit markers, so a failed first start can still be
read after a later one succeeds. A second instance (`MUXAI_AGENT`) uses `.data\logs-<name>`.

## Keys

`.env` holds two server keys. Rotation is gradual for both. Back up `.env` first. The command is
`node apps/api/dist/rotate-keys.js` (after `pnpm build`, from the repository root). Exit code 0: the
previous key is no longer needed; 1: something still needs it; 2: could not run. Both rotations below
were rehearsed with stored data on 2026-12-23 (`tests/chaos/h10-rehearsal.mjs`, private data services):
the encryption key with `--check` giving 1 before and 0 after, 2.1 s for the rotation, about 5 s for a
restart of API and worker, and supplier requests served after the old key was removed; the pepper with
used API keys moving over and an unused one answering 401 once the old pepper was removed.

### Credential encryption key

`CREDENTIALS_ENCRYPTION_KEY` encrypts provider and supplier credentials, second-factor secrets, the
contents of API batches and the key of the supplier-key fingerprints.

1. Put the old value into `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` (comma separated if several), set a
   new value (32 random bytes in base64) and restart every process.
2. `node apps/api/dist/rotate-keys.js credentials` encrypts every stored value again (audited).
   `credentials --check` only reports.
3. Remove the previous key only when the command says so. An unreadable row is listed by ID: set
   that credential again.

A rotation encrypts the fingerprint key again but does not change it, so the fingerprint history of
supplier keys stays valid.

### Lost encryption key

`503 supply_identity_unavailable` means that this database cannot compare supplier keys: the key its
fingerprint key was sealed with is not configured, typically after a restore with the wrong `.env`.
The supplier key being entered is not wrong. There is also an error in the log at start, and the
`inventory` reconciliation says `could not run`.

**If the old key still exists**, add it to `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS`, restart and follow
the rotation steps above. Nothing is lost.

**If it is lost for good**, treat it as a security event. These steps were rehearsed on a private
database (ORION):

1. Run `DELETE FROM supply_identity_keys;` on the database. The next credential that is set, or the
   worker job, makes a new fingerprint key.
2. Enter every live credential again on its own account, **accounts under a hold first**: until an
   account's key is entered again, another account can take it. `reconcile.js inventory` lists every
   live account whose credential is still unreadable.
3. Until all are entered, set no key on any other account.

Lost for good: recognition of every key that is not entered again, including removed and replaced
keys and those of archived accounts. Supplier references are still recognised. The fingerprint
history keeps its old rows (it cannot be edited) and goes on working for new keys. Provider
credentials and second-factor secrets are sealed with the same key; their recovery was not part of
this rehearsal (see [Lost second factor](#lost-second-factor)).

### API key pepper

`API_KEY_PEPPER` protects customer API keys and signs download links.

1. Put the old value into `API_KEY_PEPPER_PREVIOUS`, set a new pepper (at least 32 characters) and
   restart.
2. Old keys keep working and move to the new pepper when next used.
3. `node apps/api/dist/rotate-keys.js api-keys` lists keys not used since. Removing the previous
   pepper stops those keys: ask their owners to use or replace them first.

## Second factor

A user can turn on a time-based one-time code (TOTP) under their account. Turning it on ends their
other sessions and shows ten recovery codes once. Signing in then needs a code, and the actions below
need a code entered in the last 15 minutes. An account without a second factor is not asked, except a
platform operator where operators must have one.

**`OPERATOR_SECOND_FACTOR`** is `required` or `optional`. Empty means required when `MUXAI_MODE=live`
and optional in demo mode. When required, an operator without a second factor is refused on the actions
below with `403 SECOND_FACTOR_ENROLMENT_REQUIRED`, also as the admin of a workspace. Signing in and
turning the factor on stay open, and so do the actions that only stop things, such as switching routing
off or stopping an account. Such an operator cannot turn their own factor off
(`409 SECOND_FACTOR_MANDATORY`); another operator can still reset it, after which they enrol again.
Where it is optional, **operators should turn it on.**

**What is guarded.** An action asks for the code when it moves or grants money or credit, sets a price or
margin, exposes or changes a credential or key, puts supplier capacity into service, gives a person
rights over a workspace or operator rights, hands a workspace to another party, or starts again
something that was stopped for protection. It stays open when it only stops, takes away or reads, or
reaches none of these.

| Who | Actions that ask for a fresh code |
|---|---|
| Operator: access | granting operator rights, resetting another user's second factor, issuing a password reset link |
| Operator: workspaces | inviting an administrator into a workspace, linking a workspace to a reseller, reactivating a workspace |
| Operator: supply | approving an agreement; setting or linking a supplier credential (which includes taking over an archived account's key); recording a term or renewal; a CSV import that writes (the dry run does not ask); enabling routing and moving an account to ACTIVE (both also in bulk); adding accounts to a pool in bulk, or adding or changing a pool member other than to disable it (a change of weight or priority too: the request puts an enabled member again); giving a pool a status other than paused or archived; changing which workspaces a pool serves, its dedicated workspace or allowing shared overflow; changing an account's dedicated workspace; setting a workspace's supply profile; activating a routing policy; resolving an incident; recording or reversing an expense; publishing a cost rate |
| Operator: limits | creating, editing or archiving a quota definition; confirming a supplier figure by hand; resolving a capacity reservation; lifting an enforcement hold |
| Operator: providers | switching a provider, model or route on; changing a provider's address, supply type, supply agreement or options, or a route's options; setting or removing provider credentials; recording provider credit purchases and confirmed balances; publishing route costs |
| Operator: money | approving or refunding a payment; grants, adjustments, reversals and usage refunds; resolving a held request or unknown usage under reconciliation |
| Operator: terms of sale | billing settings (everything except alert thresholds, seller details and the hold lifetime: bank account, exchange rate, tax, default margin); publishing or withdrawing prices, margins and volume discounts; creating or changing a subscription plan, or putting one on sale |
| Workspace admin | creating or rotating an API key, or changing anything of it but its name; reseller credit transfers; buying or renewing a subscription; inviting somebody with a role other than member; changing a member's role to anything but member; resending an invitation; reactivating a member |
| Reseller | inviting an administrator for a customer workspace |

What the user sees: with a second factor and no recent code, the confirmation dialog
asks for one (`403 SECOND_FACTOR_STEP_UP`); an operator without a factor, where operators must have
one, is told to turn on two-step sign-in (`403 SECOND_FACTOR_ENROLMENT_REQUIRED`). The console's edit forms
send only what changed, so a rename or a stop does not ask.

Not asked: rejecting a payment, taking a plan off sale, placing a hold, suspending an account, a
workspace or a member, switching a provider, model or route off, disabling routing, pausing or
archiving a pool, disabling or removing a pool member, removing an account's credential, acknowledging
an incident, inviting or changing somebody to member, removing a member, revoking an invitation or a
key, renaming a key, unlinking a reseller, creating a workspace and switching the reseller flag.

Also open, by decision: deleting a workspace or a user (it needs the admin's request, the typed name and
the acknowledgement); raising rate limits and budgets; the gateway routing weights
(`PUT /api/admin/routing`); an account's `quotaGroupId` and `maxConcurrency`; editing a quota group
(`PATCH /api/admin/supply/quota-groups/:id`); a route's `maxConcurrency`; a model's `contextWindow` and
`maxOutputTokens`; creating providers, models and routes (they are always created switched off) and
drafts.

### Lost second factor

1. Device lost, recovery codes kept: enter a recovery code where a code is asked for (each works
   once), then disable and enrol again. An operator who must have a factor cannot disable it: ask
   another operator to reset it (step 2), then enrol again.
2. Both lost: **another** operator resets it (`POST /api/admin/users/<id>/second-factor/reset`, or
   from the user list in the operator console). That operator needs a fresh code if they have one. The user's sessions end and
   they sign in with the password alone, then enrol again. Verify who is asking before doing this.
3. The only operator has lost both: create a second operator from the command line and let that one
   do step 2.

### Recovery when there is no other operator

> **This needs a shell on the server and the installation's configuration** (`.env` with the database
> address and keys). Whoever has that access can make themselves an operator. Protect it, and treat
> every use of this procedure as a security event to be recorded and reviewed.

1. After `pnpm build`, from the repository root, create a temporary operator. The password is typed at
   the hidden prompt, never given as an argument:

   ```powershell
   node apps/api/dist/create-operator.js --email <temporary address> --additional
   ```

   Without `--additional` the command refuses while an active operator exists, also one who cannot
   sign in. It never changes an existing account, so use a new address.
2. Sign in as the temporary operator. It has no second factor, so no code is asked for. Where
   operators must have one, turn on two-step sign-in for it now: resetting is one of the guarded
   actions, as are inviting an administrator and reactivating a workspace.
3. Reset the locked operator's second factor (step 2 above). If the password is lost too, issue a
   password reset link for that account from the same list.
4. The first operator signs in with the password alone, enrols again and stores the new recovery
   codes.
5. The first operator removes the temporary account's operator rights.

The audit log records `operator.created` (source `cli`, `additional: true`) and
`second_factor.reset`. Run on this machine against a private database (the `node` form, with the
password piped in; the hidden prompt was not tried by hand), before `OPERATOR_SECOND_FACTOR` existed: enrol, password-only sign-in refused,
command refused without `--additional`, temporary operator created, factor reset, password-only
sign-in accepted, temporary operator's rights removed.

## Reconciliation

Four checks, all of which must report no difference:

| Check | Compares |
|---|---|
| `ledger` | every cached balance with the sum of its ledger entries |
| `procurement` | supplier expense figures and closed months with the recorded entries |
| `capacity` | quota counters and in-flight figures with the capacity reservations |
| `inventory` | live supplier subscriptions with each other: no two with one supplier key or one supplier reference (IDs only). `could not run` when keys cannot be compared |

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\verify.ps1
```

runs all four against the database of the running stack and names it in its first lines. To run
one alone, after `pnpm build`, with the same environment as the stack:

```powershell
node apps/api/dist/reconcile.js                 # all four
node apps/api/dist/reconcile.js capacity        # ledger | procurement | capacity | inventory
```

Each check ends with `reconcile: <name>: <n> difference(s)` or `could not run`; exit code 0, 1
(differences) or 2. The operator also sees the ledger check under **Financial Reports** and all
four counts in the system metrics. If there is a difference, stop and investigate before taking
further payments; never edit ledger or capacity rows.

## Supplier accounts and their keys

One account at a supplier is **one** subscription in MuxAI, because holds, limits and used allowance
belong to the supplier's account. A credential therefore belongs to one subscription only. Several
subscriptions behind one supplier key are entered as one account with several terms and quota
definitions.

MuxAI remembers every key an account has ever had as a keyed fingerprint (HMAC; never the key
itself), and every supplier reference it gave up. The history survives removing the credential,
archiving the account and `rotate-keys.js credentials`. It cannot be edited.

| What the operator sees | Meaning and what to do |
|---|---|
| "This key already belongs to another supplier subscription" (`CREDENTIAL_OF_OTHER_ACCOUNT`) | Use that subscription, or enter this one's own key. It cannot be overridden |
| "This key belongs to an archived supplier subscription" (`CREDENTIAL_OF_ARCHIVED_ACCOUNT`) | **Take over** with a reason and a fresh second-factor code. Refused while a hold, an exhausted limit or usage in a current window stands against the archived account; audited as `supply.credential.taken_over` |
| "... has, or had, this supplier account reference" (`REFERENCE_TAKEN`), or the same as a reason on enabling routing | Correct the reference, or use the existing subscription |
| `503 supply_identity_unavailable` | See [Lost encryption key](#lost-encryption-key) |

The worker job `supply.inventory.identity` runs at start and every hour. It fingerprints stored keys
that have none yet and logs a warning with account IDs when two live accounts are the same at the
supplier (possible in data from before this rule) or a key cannot be read. It disables nothing: an
operator decides which account is the real one. Neither account gets routing enabled again until
then. A key that cannot be read cannot be compared; the `inventory` reconciliation reports each such
live account as a difference.

## Supply operations

Screens are under **Supply** in the operator console. These steps follow the server contract. The browser
tests (`tests/e2e/specs/supply`) drive parts of them; not every step was walked through. Without a real supplier
they apply to the synthetic one only (see [SUPPLIER_INTEGRATION.md](SUPPLIER_INTEGRATION.md)).

| Task | How |
|---|---|
| Register subscription inventory | **Suppliers**: supplier, agreement, submit, approve. **Subscriptions**: plan, account, credential, purchase (term and price), verify, set to Active, enable routing. CSV import takes metadata only, never secrets |
| Configure capacity pools | **Capacity Pools**: add a pool, add accounts with weight and priority; optionally list the workspaces it serves or dedicate it to one. Shared limits: quota groups |
| Set limits | on the account, group or agreement (quota definitions). An account without one never routes |
| Configure routing | **Routing**: new draft for a pool (strategy) or model (hybrid policy), preview, activate. Try the simulator. To undo, activate a draft with the older content |
| Monitor usage | **Usage**, the account's quota tab, **Incidents**, System Health. Estimates are marked as such. The overview lists accounts [not in service](#not-in-service) with their reasons |
| Review profitability | **Economics**: per account and summary, with unused capacity shown apart; margin breaches and the procurement plan (advice only, nothing is bought) |
| After a supplier refusal | **Incidents**: read it, settle the matter with the supplier, then lift the hold with a reason. Resolving the incident alone lifts nothing |

A capacity reservation in `RECONCILE` waits for an operator too; how operators are told is under
[Held requests](#held-requests).

A renewal records what an operator has paid. MuxAI never buys or renews at a supplier. A CSV import or
another bulk load of many rows should be followed by
[`ANALYZE`](#after-a-restore-upgrade-or-bulk-load-run-analyze) if a month close is due.

### Renewing a subscription

1. Renew at the supplier, outside MuxAI.
2. Under **Subscriptions**, record the renewal: term and price. An operator with a second factor is asked for a fresh code.
3. If the price differs from the previous one, operators are notified. Act on it:

| Notification | What happened | What to do |
|---|---|---|
| `supply.rates_republished` | The planning rates were recomputed from the cost of the new term and the **previous** allowance | Review the rate if the plan or the term length changed; publish a correct one. Until then it can be too low |
| `supply.stated_rate_kept` | A rate an operator had stated was left as it is | Review the stated rate |
| `supply.no_rate_after_term` | No rate follows from the new term; models without a stated rate cannot be routed | Publish a rate |

The rule is in [Cost rates and the margin guard](SUBSCRIPTION_ACCOUNTING.md#cost-rates-and-the-margin-guard).
The notifications are sent in process after the renewal is stored and can be lost if the API dies at
that instant. The audit log has the entry: `supply.cost_rate_created` (cause `term_recorded`) or
`supply.stated_rate_kept`.

### While a month is being closed

A new expense, reversal, purchase, renewal or cost rate on an account whose month is being closed waits
5 s and is then refused with `409 SUPPLY_EXPENSES_BUSY` (`details.retryAfterSeconds`). Nothing is
recorded. Enter it again a few minutes later. Customers' requests do not wait.

### `CONCURRENT_CHANGE` in the log

`409 CONCURRENT_CHANGE` means that a change collided with another one at the same moment; repeat the
request. When the database caused it (a deadlock or a serialization failure), the API log has a warning
with the database's error. It is expected to be rare. A single one needs no action; a rising count means
a lock order is wrong somewhere: report it as a defect, with the log lines.

### Not in service

The overview lists every account that is not archived and that the router cannot use now, with all its
reasons:

| Reason | Look at |
|---|---|
| `AGREEMENT_NOT_APPROVED`, `AGREEMENT_SUSPENDED`, `AGREEMENT_NOT_VALID_NOW` | the agreement: status and validity dates |
| `ACCOUNT_STATE` | the account's state (a degraded account also needs a pool that allows degraded ones) |
| `NO_CURRENT_TERM` | no paid term is running: record the renewal |
| `ROUTING_OFF` | routing is disabled on the account |
| `ENFORCEMENT_HOLD` | **Incidents**: a hold on the account, its quota group or its agreement |
| `NO_ACTIVE_POOL` | the account has no enabled place in an active pool |
| `CONNECTION_DISABLED` | the provider connection is switched off or missing |
| `NO_PLANNING_RATE` | publish a cost rate |

After a quota reset an exhausted account is still listed until the next sweep, 60 s at most.
The **System Health** figure "Subscriptions with quota and concurrency room" counts capacity room only,
over the first 500 accounts; it does not say that an account is in service. That is on the Supply overview.

## Chaos and soak

[tests/chaos/README.md](../tests/chaos/README.md) has the options. Each script uses a private
database that it drops and recreates, starts its own processes and stops only those.

```powershell
node tests/chaos/kill-api-midstream.mjs            # API killed during a streamed answer
node tests/chaos/kill-api-midstream.mjs --supply   # the same through supply routing
node tests/chaos/kill-api-idempotency.mjs          # the same, then the Idempotency-Key is repeated
node tests/chaos/kill-api-before-dispatch.mjs      # killed between capacity reservation and dispatch
node tests/chaos/kill-worker.mjs                   # worker killed with work due (also --supply)
node tests/chaos/restart-data.mjs                  # PostgreSQL and Garnet restarted under load
node tests/chaos/h10-rehearsal.mjs                 # backup, restore and both key rotations
node tests/chaos/soak.mjs --minutes 30 --supply    # soak through supply routing
```

`restart-data.mjs` restarts PostgreSQL and the Redis-compatible server: it starts its own two on ports
4143 and 4144 and never touches the shared ones. The 30-minute soak ran on 2026-12-23 through supply routing to the synthetic supplier (5 clients):
25,880 requests, none refused or failed, p95 150 ms, no open holds, all four reconciliations 0, no warning
or error in the logs. Memory of the API went from 312 to 648 MiB (highest sample 717), of the worker from
270 to 155 MiB. One run of 30 minutes does not show how memory behaves over days.

## Held requests

The credit of a request stays held (reservation status `RECONCILE`) in three cases:

| Reason shown to the customer | What happened |
|---|---|
| `outcome_unknown` | The answer timed out or was cut off before any usage arrived; the provider may have done the work |
| `usage_unknown` | An answer came without a usable token count |
| `interrupted` | The request never reported an end. The worker parks its expired hold; there is no usage record |

Each request is marked as dispatched just before every call to a model, on every plan. A request
without the mark has provably sent nothing. Every minute the worker looks at expired holds: without the
mark the credit is returned (reason `UNDISPATCHED`), with it the hold is parked for an operator. That
sweep is the only automatic release. So keep the worker running.

While anything waits for a decision, every active operator gets one notification per side and UTC day.
`holds.customer_waiting` counts everything on the two reconciliation lists: parked holds, and usage
whose hold is closed but whose charge or supplier cost is still open (for example usage that arrived
after its hold was released, or a hold released without stating the supplier cost). Such a request
stays counted until the usage is decided. `holds.capacity_waiting` counts capacity reservations in
`RECONCILE`. The date in a notification is that of the oldest one. The sweep jobs publish them, so the
worker must be running for holds to be parked and for anyone to be told. Name a person who looks at
them daily.

The operator sees held requests under **Financial Reports** and, for each, either **settles** it with
the usage from the provider's console or **releases** it. Both need a reason, can state the supplier
cost, and cannot be undone. The same page lists usage whose supplier cost is still unknown.

**Order for a request on supplier capacity.** Where its capacity reservation is still in `RECONCILE`,
resolve the reservation first (**Incidents**, list **Attempts awaiting reconciliation**), then state
the cost. Until then a cost stated for a split that is still unknown answers 409
`CAPACITY_IN_RECONCILE` (details `reservationIds`) and books nothing; a held request can still be
released without a cost. The financial report does not show in advance that a request waits for its
capacity.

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
4. Sign in with it and **turn on two-step sign-in** first (in live mode operators must have it, see
   [Second factor](#second-factor)): without it the operator cannot switch on a provider, model or route
   or put an account into a pool. Then, under **Providers**, add a provider, **Set credentials** and
   switch it on.
5. Under **Models & Pricing**, add a model and a route to that provider, switch both on (they are
   created switched off), then publish a customer price. Review **Platform settings**.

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
- [ ] Keep `OPERATOR_SECOND_FACTOR` empty or `required`; each operator signs in and turns on two-step
      sign-in before approving anything.
- [ ] Name a person who looks at waiting holds and capacity reservations daily.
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
- [ ] Keep supply routing off after a restore until the steps in **Restore** are done.
- [ ] Re-apply every agreement suspension and enforcement hold made since the backup (keep an off-system note of them).
- [ ] Compare quota usage with each supplier; only then enable routing.
- [ ] Build and run the Docker setup (never run yet), and run CI (never run yet).
- [ ] Load test on the target hardware.
- [ ] Get a security review and legal and tax review.

## Blocked: not verifiable on the build machine

| Item | Missing | State |
|---|---|---|
| `compose.yaml`, `infra/docker` | Docker | kept current with the variables; never run. The synthetic supplier is not part of it |
| `.github/workflows/ci.yml` | a Git host with a runner | never run; no browser tests in it |
| BullMQ queue driver | a real Redis | not available |
| PowerShell 7 | not installed | scripts run on Windows PowerShell 5.1 only |
