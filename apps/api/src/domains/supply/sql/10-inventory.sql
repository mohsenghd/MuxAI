-- Supply inventory rules Prisma cannot express. Idempotent. Owner: ORION.

-- An agreement is APPROVED exactly while an approval record is in force, and never without a start.
ALTER TABLE supplier_agreements DROP CONSTRAINT IF EXISTS supplier_agreements_approval_consistent;
ALTER TABLE supplier_agreements ADD CONSTRAINT supplier_agreements_approval_consistent
  CHECK ((status = 'APPROVED') = (current_approval_id IS NOT NULL)
         AND (status <> 'APPROVED' OR valid_from IS NOT NULL));
ALTER TABLE supplier_agreements DROP CONSTRAINT IF EXISTS supplier_agreements_period;
ALTER TABLE supplier_agreements ADD CONSTRAINT supplier_agreements_period
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to > valid_from);

ALTER TABLE supplier_agreements DROP CONSTRAINT IF EXISTS supplier_agreements_overflow_cap;
ALTER TABLE supplier_agreements ADD CONSTRAINT supplier_agreements_overflow_cap
  CHECK (overflow_cap IS NULL OR overflow_cap > 0);
-- https only, without a path.
ALTER TABLE supplier_agreements DROP CONSTRAINT IF EXISTS supplier_agreements_approved_origins;
ALTER TABLE supplier_agreements ADD CONSTRAINT supplier_agreements_approved_origins
  CHECK (array_to_string(approved_origins, ' ', '?') ~ '^(https://[^/ @?#]+( |$))*$');

ALTER TABLE supply_connections DROP CONSTRAINT IF EXISTS supply_connections_vocabulary;
ALTER TABLE supply_connections ADD CONSTRAINT supply_connections_vocabulary
  CHECK (commercial_mode IN ('BUNDLE', 'FIXED', 'HYBRID')
         AND access_method IN ('PROGRAMMATIC_CREDENTIAL', 'PORTAL_LOGIN_ONLY'));
-- No secret is ever stored for a portal login.
CREATE OR REPLACE FUNCTION supply_credential_needs_programmatic_access() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM supply_connections
              WHERE provider_id = NEW.provider_id AND access_method = 'PORTAL_LOGIN_ONLY') THEN
    RAISE EXCEPTION 'connection % has a portal login only: no credential is stored', NEW.provider_id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER supply_credentials_programmatic_access
  BEFORE INSERT OR UPDATE ON supply_credentials
  FOR EACH ROW EXECUTE FUNCTION supply_credential_needs_programmatic_access();

ALTER TABLE supplier_agreement_approvals DROP CONSTRAINT IF EXISTS supplier_agreement_approvals_complete;
ALTER TABLE supplier_agreement_approvals ADD CONSTRAINT supplier_agreement_approvals_complete
  CHECK (btrim(document_ref) <> '' AND btrim(attestation) <> '' AND btrim(approved_by_user_id) <> ''
         AND btrim(approved_by_name) <> '');

ALTER TABLE supply_plans DROP CONSTRAINT IF EXISTS supply_plans_cycle;
ALTER TABLE supply_plans ADD CONSTRAINT supply_plans_cycle
  CHECK ((billing_cycle = 'CUSTOM') = (cycle_days IS NOT NULL) AND (cycle_days IS NULL OR cycle_days > 0)
         AND (list_price IS NULL OR list_price >= 0));

ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_supply_type;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_supply_type
  CHECK (supply_type IN ('SUBSCRIPTION_CAPACITY', 'ENTERPRISE_CAPACITY', 'DEDICATED_CAPACITY'));
-- Routing never stays enabled without a credential or on an archived account.
ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_routing;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_routing
  CHECK (NOT routing_enabled OR (credential_id IS NOT NULL AND archived_at IS NULL));
ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_archived_consistent;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_archived_consistent
  CHECK ((state = 'ARCHIVED') = (archived_at IS NOT NULL));
ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_limits;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_limits
  CHECK (max_concurrency IS NULL OR max_concurrency > 0);
ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_attestation;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_attestation
  CHECK (num_nulls(attested_at, attested_by_user_id, attestation_evidence, attestation_reference) IN (0, 4)
         AND (attested_at IS NULL
              OR (attestation_evidence IN ('LIVE_SMOKE_RUN', 'SELLER_CONFIRMATION')
                  AND btrim(attestation_reference) <> '')));
-- The full address is never stored.
ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_email_masked;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_email_masked
  CHECK (masked_email IS NULL OR masked_email LIKE '_***@%');

ALTER TABLE supply_terms DROP CONSTRAINT IF EXISTS supply_terms_valid;
ALTER TABLE supply_terms ADD CONSTRAINT supply_terms_valid
  CHECK (ends_at > starts_at AND sequence > 0 AND rate_to_usd > 0 AND price >= 0 AND procurement_tax >= 0
         AND initial_verification >= 0 AND repeated_verification >= 0 AND other_costs >= 0
         AND landed_cost >= 0);

ALTER TABLE supply_pools DROP CONSTRAINT IF EXISTS supply_pools_limits;
ALTER TABLE supply_pools ADD CONSTRAINT supply_pools_limits
  CHECK (max_concurrency IS NULL OR max_concurrency > 0);
ALTER TABLE supply_pool_members DROP CONSTRAINT IF EXISTS supply_pool_members_weight;
-- 0 = standby.
ALTER TABLE supply_pool_members ADD CONSTRAINT supply_pool_members_weight CHECK (weight >= 0);
ALTER TABLE supply_quota_groups DROP CONSTRAINT IF EXISTS supply_quota_groups_valid;
ALTER TABLE supply_quota_groups ADD CONSTRAINT supply_quota_groups_valid
  CHECK (parent_group_id IS DISTINCT FROM id AND (max_concurrency IS NULL OR max_concurrency > 0));
ALTER TABLE supply_workspace_profiles DROP CONSTRAINT IF EXISTS supply_workspace_profiles_mode;
ALTER TABLE supply_workspace_profiles ADD CONSTRAINT supply_workspace_profiles_mode
  CHECK (dedicated_mode IN ('DEDICATED_ONLY', 'DEDICATED_WITH_SHARED_FALLBACK', 'SHARED_ONLY'));

-- Whole days before the end of a term; zero is the expiry itself.
ALTER TABLE supply_inventory_settings DROP CONSTRAINT IF EXISTS supply_inventory_settings_valid;
ALTER TABLE supply_inventory_settings ADD CONSTRAINT supply_inventory_settings_valid
  CHECK (id = 'default' AND 0 < ALL (warning_days));
ALTER TABLE supply_accounts DROP CONSTRAINT IF EXISTS supply_accounts_warning_days;
ALTER TABLE supply_accounts ADD CONSTRAINT supply_accounts_warning_days
  CHECK (0 < ALL (warning_days) AND (own_warning_days OR cardinality(warning_days) = 0));

ALTER TABLE supply_account_identities DROP CONSTRAINT IF EXISTS supply_account_identities_value;
ALTER TABLE supply_account_identities ADD CONSTRAINT supply_account_identities_value
  CHECK (CASE kind WHEN 'CREDENTIAL' THEN key_id IS NOT NULL AND value ~ '^[0-9a-f]{64}$'
         ELSE key_id IS NULL AND btrim(value) <> '' END);

-- History: approvals, terms and lifecycle events are never changed or removed; an account and an
-- agreement are archived or terminated, never deleted.
CREATE OR REPLACE FUNCTION supply_inventory_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% keeps its history (% rejected)', TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE OR REPLACE TRIGGER supplier_agreement_approvals_append_only
  BEFORE UPDATE OR DELETE ON supplier_agreement_approvals
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supplier_agreement_approvals_no_truncate
  BEFORE TRUNCATE ON supplier_agreement_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_terms_append_only
  BEFORE UPDATE OR DELETE ON supply_terms
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_terms_no_truncate
  BEFORE TRUNCATE ON supply_terms
  FOR EACH STATEMENT EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_account_events_append_only
  BEFORE UPDATE OR DELETE ON supply_account_events
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_account_events_no_truncate
  BEFORE TRUNCATE ON supply_account_events
  FOR EACH STATEMENT EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_accounts_no_delete
  BEFORE DELETE ON supply_accounts
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_connections_no_delete
  BEFORE DELETE ON supply_connections
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supplier_agreements_no_delete
  BEFORE DELETE ON supplier_agreements
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_account_identities_append_only
  BEFORE UPDATE OR DELETE ON supply_account_identities
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();
CREATE OR REPLACE TRIGGER supply_account_identities_no_truncate
  BEFORE TRUNCATE ON supply_account_identities
  FOR EACH STATEMENT EXECUTE FUNCTION supply_inventory_reject_mutation();
