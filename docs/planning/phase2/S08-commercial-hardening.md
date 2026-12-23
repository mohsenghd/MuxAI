# S08 — Commercial Hardening

What separates the Phase 1 MVP from a release candidate that can carry paying customers.
Worked in Wave 3, in this order, by the named owner. Each item ends with a real status in
`docs/COMMERCIAL_READINESS.md`: Verified locally · Implemented but unverified · Blocked (with
the missing resource) · Owner action.

## Must be verified locally

| # | Item | Owner | Done when |
|---|---|---|---|
| H1 | Idempotency for synchronous `/v1` requests: `Idempotency-Key` header, stored key with request fingerprint, in-flight duplicate refused, completed duplicate answered with the original request ID and charge and no new charge. Response bodies are still not stored. | NOVA (TERRA for the billing side) | Sequential and concurrent duplicates produce one charge; a different body with the same key is refused |
| H2 | Upstream destination pinning: resolve, validate against the address rules, connect to the validated address with the original host name for TLS; re-validate on every connection. | NOVA | The rebinding test in S07 passes; existing destination tests pass |
| H3 | Second factor (TOTP with recovery codes) for platform operators, optional for workspace admins; required for supply and payment approval actions when enabled. | ORION, LUNA | Enrolment, login, recovery, reset by another operator; audit entries |
| H4 | Rotation commands for the credential encryption key (re-encrypt provider and supply credentials) and for the API-key pepper (versioned verifier, old keys keep working until rotated). | ORION | Rotation rehearsed on a copy; every credential still decrypts; every API key still verifies |
| H5 | Configurable alert thresholds; exchange rate carries an expiry and the UI warns when it is stale. | TERRA | Changing thresholds changes when alerts fire; stale rate is visible to operators |
| H6 | Sign-in throttling that cannot be used to lock out someone else: progressive delay per address and per address-and-account, no hard account lock from a third party. | ORION | Test: an attacker's failures do not block the real user from another address |
| H7 | Session CSRF secret no longer stored in clear; audit of profile edits and workspace switches. | ORION | Covered by tests |
| H8 | Content Security Policy without `unsafe-inline` where the framework allows it (nonces); accessibility pass on the Supply section. | LUNA | Headers checked in e2e; no console CSP violations on any page |
| H9 | Operational visibility: metrics for supply (capacity, in-flight, holds, sweeper lag, incidents, reconciliation differences) on the System Health screen and the operator metrics endpoint; structured logs carry request, source and reservation IDs with secrets redacted. | ATLAS | Visible in the UI and asserted in a test |
| H10 | Backup and restore procedure covering the database, storage and keys; upgrade procedure from Phase 1; both rehearsed. | ATLAS | Rehearsal recorded with timings |
| H11 | Chaos and soak: the chaos runs of S07 and a 30-minute soak at moderate load with reconciliations at the end. | ATLAS, VEGA | Zero unresolved holds, zero reconciliation differences |
| H12 | Dependency audit, licence inventory and a software bill of materials; no dependency with a known critical advisory left unexplained. | ATLAS | Reports in `docs/`; findings triaged |
| H13 | Authorization matrix and leak tests over every route, including all new supply routes. | VEGA | Part of the adversarial suite |

## Cannot be verified on this machine

| # | Item | Missing resource | What Phase 2 still does |
|---|---|---|---|
| H14 | Docker Compose, CI workflow, BullMQ driver | Docker, a Git host, a real Redis | Keep the files current with the new services and variables; mark Blocked |
| H15 | Reverse proxy with TLS, `Secure` cookies, trusted proxy hops | A server with a domain | Document the exact procedure; mark Blocked |
| H16 | Outgoing mail against a real server | SMTP account | Local sink only; mark Blocked |
| H17 | Every real AI provider adapter | API keys and a budget | Only if the owner asks in chat, names the providers and gives a budget: one plain, one streamed, one tool and one failing call per provider, recorded cost compared with the vendor's figures. Otherwise "Implemented but unverified" |
| H18 | Any real subscription supplier | The supplier's integration specification, programmatic credentials and written authorization | Adapter template, onboarding checklist and the list of missing information per supplier |

## Owner actions (outside the repository)

Written supplier authorizations and their document references; terms of service, privacy
notice and data-processing terms; tax and invoicing requirements of the jurisdictions served;
an independent security review and penetration test; monitoring and off-site backups in the
hosting environment; the decision on who approves agreements and payments.

## `docs/COMMERCIAL_READINESS.md`

Written by ASTRA at the end: one row per item above and per P0/P1 feature with its status and
evidence, then a plain statement of what "ready" means today — for example: ready for a
controlled pilot with synthetic and metered supply after H14–H18 are done in the target
environment — and what is still required before commercial activation. No status is claimed
without evidence.
