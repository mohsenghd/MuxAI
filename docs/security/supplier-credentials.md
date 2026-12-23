# Supplier and provider credentials: security notes

What the platform does, from the code. No penetration test and no external review has been done.

- Credentials are write-only and stored encrypted with `CREDENTIALS_ENCRYPTION_KEY`; no response,
  export or log carries them. Adapter errors are masked against the credentials of the call.
- One supplier-side account is one subscription, so that a second entry of the same key cannot get
  around a hold or a limit. Every key an account ever had is kept as an HMAC fingerprint, never the
  key; the history is append-only. The HMAC key is sealed by the same vault and re-encrypted, not
  replaced, by a rotation.
- Taking over an archived account's key needs a reason and, for users who enrolled one, a fresh
  second-factor code. It is refused while anything stands against that account, and audited.
- Setting credentials, purchases, approvals and money actions ask for a second factor only from users
  who turned it on ([operations.md](../operations.md#second-factor)). Operators should.
- Losing the encryption key loses every stored credential and the means to recognise keys seen
  before. It is a security event ([operations.md](../operations.md#lost-encryption-key)).
- Limits: a key that cannot be read cannot be compared (the `inventory` reconciliation reports it); supplier references are compared
  exactly (whether a supplier ignores case is not known).
