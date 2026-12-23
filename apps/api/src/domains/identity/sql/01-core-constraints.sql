-- Identity rules Prisma cannot express. Idempotent: applied after `prisma db push` by
-- packages/database/scripts/test-db.mjs and copied verbatim into the migration.

-- Emails are compared and stored in lower case; a mixed-case duplicate account is impossible.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_lowercase;
ALTER TABLE users ADD CONSTRAINT users_email_lowercase CHECK (email = lower(email));
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_email_lowercase;
ALTER TABLE invitations ADD CONSTRAINT invitations_email_lowercase CHECK (email = lower(email));

-- One reseller level: a workspace is a reseller or a reseller's customer, never both. Together
-- with the service check that the parent is a reseller this makes deeper trees unrepresentable.
ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_reseller_one_level;
ALTER TABLE workspaces ADD CONSTRAINT workspaces_reseller_one_level
  CHECK (reseller_workspace_id IS NULL OR (is_reseller = false AND reseller_workspace_id <> id));

ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_spending_limit_non_negative;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_spending_limit_non_negative
  CHECK (spending_limit_nano IS NULL OR spending_limit_nano >= 0);
ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_revoked_consistent;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_revoked_consistent
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL));

-- An invitation is closed at most one way.
ALTER TABLE invitations DROP CONSTRAINT IF EXISTS invitations_closed_once;
ALTER TABLE invitations ADD CONSTRAINT invitations_closed_once
  CHECK (accepted_at IS NULL OR revoked_at IS NULL);

-- One open invitation per email and workspace.
CREATE UNIQUE INDEX IF NOT EXISTS invitations_one_open_per_email
  ON invitations (workspace_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Platform notifications have no workspace, and NULLs never collide in the general unique index.
CREATE UNIQUE INDEX IF NOT EXISTS notifications_platform_dedupe_key
  ON notifications (user_id, dedupe_key)
  WHERE workspace_id IS NULL;

-- Append-only audit log. The default SQLSTATE (P0001) keeps the message intact through Prisma.
CREATE OR REPLACE FUNCTION audit_log_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% rejected)', TG_OP;
END;
$$;

CREATE OR REPLACE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_reject_mutation();

CREATE OR REPLACE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_reject_mutation();
