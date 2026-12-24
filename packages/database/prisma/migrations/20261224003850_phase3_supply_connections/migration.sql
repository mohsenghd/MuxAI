-- CreateEnum
CREATE TYPE "UsageOverflowSplit" AS ENUM ('NONE', 'KNOWN', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "supply_overage_split" AS ENUM ('NONE', 'KNOWN', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "supply_overage_control_kind" AS ENUM ('HARD_STOP_ENABLED', 'SELLER_BALANCE');

-- AlterTable
ALTER TABLE "gateway_attempts" ADD COLUMN     "overage" JSONB;

-- AlterTable
ALTER TABLE "supplier_agreements" ADD COLUMN     "approved_origins" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "exclusive_use" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "overflow_cap" BIGINT,
ADD COLUMN     "product_reference" TEXT;

-- AlterTable
ALTER TABLE "supply_accounts" ADD COLUMN     "attestation_evidence" TEXT,
ADD COLUMN     "attestation_reference" TEXT,
ADD COLUMN     "attested_at" TIMESTAMPTZ(3),
ADD COLUMN     "attested_by_user_id" TEXT,
ADD COLUMN     "last_check_detail" TEXT,
ADD COLUMN     "last_check_failure_class" TEXT,
ADD COLUMN     "last_check_status" TEXT,
ADD COLUMN     "last_sync_error_at" TIMESTAMPTZ(3),
ADD COLUMN     "last_sync_error_code" TEXT;

-- AlterTable
ALTER TABLE "supply_capacity_reservation_holds" ADD COLUMN     "overflow_amount" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "overflow_consumed" BIGINT;

-- AlterTable
ALTER TABLE "supply_cost_rates" ADD COLUMN     "overflow_cache_write" BIGINT,
ADD COLUMN     "overflow_cached_input" BIGINT,
ADD COLUMN     "overflow_input" BIGINT,
ADD COLUMN     "overflow_output" BIGINT,
ADD COLUMN     "overflow_per_audio_second" BIGINT,
ADD COLUMN     "overflow_per_image" BIGINT,
ADD COLUMN     "overflow_per_request" BIGINT,
ADD COLUMN     "overflow_per_video_second" BIGINT;

-- AlterTable
ALTER TABLE "supply_quota_definitions" ADD COLUMN     "overflow_metered" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "renews" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "report_tolerance_bps" INTEGER NOT NULL DEFAULT 100;

-- AlterTable
ALTER TABLE "supply_reconciliations" ADD COLUMN     "beyond_tolerance" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "usage_attempts" ADD COLUMN     "capacity_reservation_id" TEXT,
ADD COLUMN     "overflow_cost" BIGINT,
ADD COLUMN     "overflow_exposure" BIGINT,
ADD COLUMN     "overflow_resolved_cost" BIGINT,
ADD COLUMN     "overflow_split" "UsageOverflowSplit",
ADD COLUMN     "overflow_unit_costs" JSONB,
ADD COLUMN     "overflow_usage" JSONB;

-- CreateTable
CREATE TABLE "supply_overflow_caps" (
    "id" TEXT NOT NULL,
    "scope" "supply_quota_scope" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "cap_cost" BIGINT,
    "held_cost" BIGINT NOT NULL DEFAULT 0,
    "spent_cost" BIGINT NOT NULL DEFAULT 0,
    "open_cost" BIGINT NOT NULL DEFAULT 0,
    "valid_from" TIMESTAMPTZ(3) NOT NULL,
    "valid_to" TIMESTAMPTZ(3),
    "reason" TEXT,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "archived_at" TIMESTAMPTZ(3),

    CONSTRAINT "supply_overflow_caps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_overflow_usages" (
    "reservation_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "cap_ids" TEXT[],
    "held_cost" BIGINT NOT NULL,
    "unit_costs" JSONB NOT NULL,
    "cost_rate_id" TEXT NOT NULL,
    "split" "supply_overage_split",
    "overflow_usage" JSONB,
    "cost" BIGINT,
    "open_cost" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by_user_id" TEXT,
    "resolution_reason" TEXT,

    CONSTRAINT "supply_overflow_usages_pkey" PRIMARY KEY ("reservation_id")
);

-- CreateTable
CREATE TABLE "supply_overage_controls" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "kind" "supply_overage_control_kind" NOT NULL,
    "in_force" BOOLEAN NOT NULL,
    "balances" JSONB,
    "exposure_cost" BIGINT,
    "no_auto_recharge" BOOLEAN NOT NULL DEFAULT false,
    "no_credit_line" BOOLEAN NOT NULL DEFAULT false,
    "as_of" TIMESTAMPTZ(3) NOT NULL,
    "valid_until" TIMESTAMPTZ(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_overage_controls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_balance_thresholds" (
    "account_id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "threshold" TEXT NOT NULL,
    "alerted_at" TIMESTAMPTZ(3),
    "updated_by_user_id" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_balance_thresholds_pkey" PRIMARY KEY ("account_id","currency")
);

-- CreateTable
CREATE TABLE "supply_balance_snapshots" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "reported_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "available" BOOLEAN,

    CONSTRAINT "supply_balance_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_balance_lines" (
    "snapshot_id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "total" TEXT NOT NULL,
    "granted" TEXT,
    "topped_up" TEXT,

    CONSTRAINT "supply_balance_lines_pkey" PRIMARY KEY ("snapshot_id","currency")
);

-- CreateTable
CREATE TABLE "supply_connections" (
    "provider_id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "commercial_mode" TEXT NOT NULL,
    "access_method" TEXT NOT NULL,
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_connections_pkey" PRIMARY KEY ("provider_id")
);

-- CreateIndex
CREATE INDEX "supply_overflow_caps_scope_scope_id_idx" ON "supply_overflow_caps"("scope", "scope_id");

-- CreateIndex
CREATE INDEX "supply_overflow_caps_created_at_id_idx" ON "supply_overflow_caps"("created_at", "id");

-- CreateIndex
CREATE INDEX "supply_overflow_usages_account_id_created_at_idx" ON "supply_overflow_usages"("account_id", "created_at");

-- CreateIndex
CREATE INDEX "supply_overflow_usages_split_resolved_at_idx" ON "supply_overflow_usages"("split", "resolved_at");

-- CreateIndex
CREATE INDEX "supply_overage_controls_account_id_kind_created_at_idx" ON "supply_overage_controls"("account_id", "kind", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "supply_balance_snapshots_account_id_reported_at_key" ON "supply_balance_snapshots"("account_id", "reported_at");

-- CreateIndex
CREATE INDEX "supply_connections_agreement_id_idx" ON "supply_connections"("agreement_id");

-- CreateIndex
CREATE INDEX "supply_connections_created_at_provider_id_idx" ON "supply_connections"("created_at", "provider_id");

-- CreateIndex
CREATE INDEX "usage_attempts_supply_account_id_overflow_split_idx" ON "usage_attempts"("supply_account_id", "overflow_split");

-- AddForeignKey
ALTER TABLE "supply_overflow_usages" ADD CONSTRAINT "supply_overflow_usages_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "supply_capacity_reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_balance_lines" ADD CONSTRAINT "supply_balance_lines_snapshot_id_fkey" FOREIGN KEY ("snapshot_id") REFERENCES "supply_balance_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_connections" ADD CONSTRAINT "supply_connections_agreement_id_supplier_id_fkey" FOREIGN KEY ("agreement_id", "supplier_id") REFERENCES "supplier_agreements"("id", "supplier_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ======== apps/api/src/domains/billing/sql/01-billing-constraints.sql (verbatim)
-- Billing: rules Prisma cannot express. Idempotent. Copied verbatim into a migration by ORION.

-- ---------------------------------------------------------------- append-only tables
CREATE OR REPLACE FUNCTION billing_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % rejected', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ledger_accounts', 'ledger_transactions', 'ledger_legs', 'price_versions', 'price_entries',
    'plan_versions', 'volume_discount_versions'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION billing_reject_mutation()',
      t || '_append_only', t);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION billing_reject_mutation()',
      t || '_no_truncate', t);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------- payment snapshot
CREATE OR REPLACE FUNCTION billing_guard_payment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.id, NEW.invoice_sequence, NEW.workspace_id, NEW.purpose, NEW.amount_toman, NEW.tax_bps,
      NEW.tax_toman, NEW.total_toman, NEW.toman_per_usd, NEW.credit_amount, NEW.created_at,
      NEW.subscription_id, NEW.plan_version_id, NEW.interval)
     IS DISTINCT FROM
     (OLD.id, OLD.invoice_sequence, OLD.workspace_id, OLD.purpose, OLD.amount_toman, OLD.tax_bps,
      OLD.tax_toman, OLD.total_toman, OLD.toman_per_usd, OLD.credit_amount, OLD.created_at,
      OLD.subscription_id, OLD.plan_version_id, OLD.interval) THEN
    RAISE EXCEPTION 'the financial snapshot of a payment is immutable'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.invoice_parties IS NOT NULL AND NEW.invoice_parties IS DISTINCT FROM OLD.invoice_parties THEN
    RAISE EXCEPTION 'the seller and payee of a submitted payment are immutable'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('APPROVED', 'REJECTED') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'a decided payment cannot change status' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payments_guard ON payments;
CREATE TRIGGER payments_guard BEFORE UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION billing_guard_payment();

-- ---------------------------------------------------------------- subscription terms
CREATE OR REPLACE FUNCTION billing_guard_subscription_term() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.cancelled_at IS NOT NULL
     OR to_jsonb(NEW) - 'cancelled_at' IS DISTINCT FROM to_jsonb(OLD) - 'cancelled_at' THEN
    RAISE EXCEPTION 'subscription terms are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS subscription_terms_guard ON subscription_terms;
CREATE TRIGGER subscription_terms_guard BEFORE UPDATE OR DELETE ON subscription_terms
  FOR EACH ROW EXECUTE FUNCTION billing_guard_subscription_term();

-- ---------------------------------------------------------------- CHECK constraints
ALTER TABLE ledger_accounts DROP CONSTRAINT IF EXISTS ledger_accounts_scope_check;
ALTER TABLE ledger_accounts ADD CONSTRAINT ledger_accounts_scope_check
  CHECK ((kind::text IN ('WALLET_AVAILABLE', 'WALLET_RESERVED')) = (workspace_id IS NOT NULL));

ALTER TABLE ledger_legs DROP CONSTRAINT IF EXISTS ledger_legs_amount_check;
ALTER TABLE ledger_legs ADD CONSTRAINT ledger_legs_amount_check CHECK (amount > 0);
ALTER TABLE ledger_legs DROP CONSTRAINT IF EXISTS ledger_legs_accounts_check;
ALTER TABLE ledger_legs ADD CONSTRAINT ledger_legs_accounts_check
  CHECK (from_account_id <> to_account_id);

ALTER TABLE ledger_transactions DROP CONSTRAINT IF EXISTS ledger_transactions_original_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_original_check
  CHECK ((original_amount IS NULL) = (original_currency IS NULL)
         AND (original_amount IS NULL OR original_amount > 0)
         AND (toman_per_usd IS NULL OR toman_per_usd > 0));

ALTER TABLE wallet_balances DROP CONSTRAINT IF EXISTS wallet_balances_available_check;
ALTER TABLE wallet_balances ADD CONSTRAINT wallet_balances_available_check CHECK (available >= 0);
ALTER TABLE wallet_balances DROP CONSTRAINT IF EXISTS wallet_balances_reserved_check;
ALTER TABLE wallet_balances ADD CONSTRAINT wallet_balances_reserved_check CHECK (reserved >= 0);

ALTER TABLE credit_lots DROP CONSTRAINT IF EXISTS credit_lots_amounts_check;
ALTER TABLE credit_lots ADD CONSTRAINT credit_lots_amounts_check
  CHECK (original_amount > 0 AND remaining >= 0 AND remaining <= original_amount);

ALTER TABLE reservations DROP CONSTRAINT IF EXISTS reservations_amounts_check;
ALTER TABLE reservations ADD CONSTRAINT reservations_amounts_check
  CHECK (amount >= 0 AND (charged IS NULL OR charged >= 0) AND (released IS NULL OR released >= 0));

ALTER TABLE reservations DROP CONSTRAINT IF EXISTS reservations_meter_check;
ALTER TABLE reservations ADD CONSTRAINT reservations_meter_check
  CHECK ((funding::text = 'SUBSCRIPTION') = (allowance_meter_id IS NOT NULL));

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_amounts_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_amounts_check
  CHECK (computed_charge >= 0 AND charged >= 0 AND written_off >= 0
         AND refunded BETWEEN 0 AND charged AND refunded_paid BETWEEN 0 AND charged_paid
         AND refunded_paid <= refunded AND refunded - refunded_paid <= charged_promo
         AND known_supplier_cost >= 0 AND (supplier_cost IS NULL OR supplier_cost >= 0)
         AND charged_paid >= 0 AND charged_promo >= 0
         AND (funding::text <> 'WALLET' OR charged_paid + charged_promo = charged));

ALTER TABLE reservations DROP CONSTRAINT IF EXISTS reservations_discount_check;
ALTER TABLE reservations ADD CONSTRAINT reservations_discount_check
  CHECK (discount_bps BETWEEN 0 AND 9999);
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_discount_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_discount_check
  CHECK (discount_bps BETWEEN 0 AND 9999);

ALTER TABLE billing_alerts DROP CONSTRAINT IF EXISTS billing_alerts_values_check;
ALTER TABLE billing_alerts ADD CONSTRAINT billing_alerts_values_check
  CHECK (threshold_percent BETWEEN 1 AND 100 AND total > 0 AND used >= 0
         AND (kind::text = 'BUDGET') = (budget_scope IS NOT NULL)
         AND (kind::text = 'BUDGET') = (budget_scope_id IS NOT NULL));

ALTER TABLE price_versions DROP CONSTRAINT IF EXISTS price_versions_scope_check;
ALTER TABLE price_versions ADD CONSTRAINT price_versions_scope_check
  CHECK ((scope::text = 'PUBLIC') = (scope_workspace_id IS NULL));

ALTER TABLE price_entries DROP CONSTRAINT IF EXISTS price_entries_amounts_check;
ALTER TABLE price_entries ADD CONSTRAINT price_entries_amounts_check
  CHECK (input >= 0 AND cached_input >= 0 AND cache_write >= 0 AND output >= 0
         AND COALESCE(per_image, 0) >= 0 AND COALESCE(per_audio_second, 0) >= 0
         AND COALESCE(per_video_second, 0) >= 0 AND COALESCE(per_request, 0) >= 0
         AND (target_margin_bps IS NULL OR target_margin_bps BETWEEN 0 AND 9999));

ALTER TABLE billing_settings DROP CONSTRAINT IF EXISTS billing_settings_values_check;
ALTER TABLE billing_settings ADD CONSTRAINT billing_settings_values_check
  CHECK (id = 'default' AND toman_per_usd > 0 AND tax_bps BETWEEN 0 AND 10000
         AND default_target_margin_bps BETWEEN 0 AND 9999 AND reservation_ttl_seconds > 0);
ALTER TABLE billing_settings DROP CONSTRAINT IF EXISTS billing_settings_alerts_check;
ALTER TABLE billing_settings ADD CONSTRAINT billing_settings_alerts_check
  CHECK (toman_rate_valid_hours BETWEEN 1 AND 8760
         AND toman_rate_notice_hours BETWEEN 0 AND toman_rate_valid_hours - 1
         AND margin_warning_bps BETWEEN 0 AND 9999
         AND wallet_alert_percents IS NOT NULL AND budget_alert_percents IS NOT NULL
         AND cardinality(wallet_alert_percents) BETWEEN 1 AND 10
         AND cardinality(budget_alert_percents) BETWEEN 1 AND 10
         AND 1 <= ALL (wallet_alert_percents) AND 100 >= ALL (wallet_alert_percents)
         AND 1 <= ALL (budget_alert_percents) AND 100 >= ALL (budget_alert_percents));
ALTER TABLE billing_settings DROP CONSTRAINT IF EXISTS billing_settings_payee_check;
ALTER TABLE billing_settings ADD CONSTRAINT billing_settings_payee_check
  CHECK (payee_iban IS NULL OR payee_iban ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$');

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amounts_check;
ALTER TABLE payments ADD CONSTRAINT payments_amounts_check
  CHECK (amount_toman > 0 AND tax_bps >= 0 AND tax_toman >= 0
         AND total_toman = amount_toman + tax_toman AND toman_per_usd > 0 AND credit_amount > 0);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_state_check;
ALTER TABLE payments ADD CONSTRAINT payments_state_check
  CHECK ((status::text = 'REQUESTED' OR bank_reference IS NOT NULL)
         AND ((status::text IN ('APPROVED', 'REJECTED')) = (decided_at IS NOT NULL)));

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_purpose_check;
ALTER TABLE payments ADD CONSTRAINT payments_purpose_check
  CHECK ((purpose::text = 'SUBSCRIPTION') = (subscription_id IS NOT NULL)
         AND (purpose::text = 'SUBSCRIPTION') = (plan_version_id IS NOT NULL)
         AND (purpose::text = 'SUBSCRIPTION') = (interval IS NOT NULL));

ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_amounts_check;
ALTER TABLE budgets ADD CONSTRAINT budgets_amounts_check
  CHECK (consumed >= 0 AND reserved >= 0 AND (limit_amount IS NULL OR limit_amount >= 0)
         AND (scope::text = 'API_KEY') = (limit_amount IS NULL));

ALTER TABLE plan_versions DROP CONSTRAINT IF EXISTS plan_versions_values_check;
ALTER TABLE plan_versions ADD CONSTRAINT plan_versions_values_check
  CHECK (COALESCE(monthly_price, annual_price) IS NOT NULL
         AND COALESCE(monthly_price, 1) > 0 AND COALESCE(annual_price, 1) > 0
         AND seat_count > 0 AND allowance_per_seat > 0 AND api_credit_grant >= 0);

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_state_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_state_check
  CHECK ((status::text NOT IN ('ACTIVE', 'EXPIRED') OR (starts_at IS NOT NULL AND ends_at IS NOT NULL))
         AND (status::text <> 'CANCELLED' OR cancelled_at IS NOT NULL));

ALTER TABLE subscription_terms DROP CONSTRAINT IF EXISTS subscription_terms_values_check;
ALTER TABLE subscription_terms ADD CONSTRAINT subscription_terms_values_check
  CHECK (amount > 0 AND ends_at > starts_at AND start_month >= 0 AND months > 0);

ALTER TABLE subscription_seats DROP CONSTRAINT IF EXISTS subscription_seats_user_check;
ALTER TABLE subscription_seats ADD CONSTRAINT subscription_seats_user_check
  CHECK ((user_id IS NULL) = (assigned_at IS NULL));

ALTER TABLE allowance_meters DROP CONSTRAINT IF EXISTS allowance_meters_values_check;
ALTER TABLE allowance_meters ADD CONSTRAINT allowance_meters_values_check
  CHECK (limit_amount >= 0 AND consumed >= 0 AND reserved >= 0
         AND consumed + reserved <= limit_amount AND period_end > period_start);

-- ---------------------------------------------------------------- reference rows
INSERT INTO ledger_accounts (id, kind) VALUES
  ('platform:EXTERNAL_PAYMENTS', 'EXTERNAL_PAYMENTS'),
  ('platform:PROMO_FUNDING', 'PROMO_FUNDING'),
  ('platform:REVENUE_USAGE', 'REVENUE_USAGE'),
  ('platform:SUBSCRIPTION_DEFERRED', 'SUBSCRIPTION_DEFERRED'),
  ('platform:REVENUE_SUBSCRIPTION', 'REVENUE_SUBSCRIPTION'),
  ('platform:BREAKAGE', 'BREAKAGE'),
  ('platform:ADJUSTMENTS', 'ADJUSTMENTS'),
  ('platform:WRITE_OFF', 'WRITE_OFF')
ON CONFLICT (id) DO NOTHING;

INSERT INTO billing_settings (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;

-- ======== apps/api/src/domains/gateway/sql/01-constraints.sql (verbatim)
-- Gateway constraints Prisma cannot express. Idempotent. Owner: NOVA.

CREATE OR REPLACE FUNCTION gateway_reject_cost_version_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'route_cost_versions is immutable: % rejected', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS route_cost_versions_immutable ON route_cost_versions;
CREATE TRIGGER route_cost_versions_immutable
  BEFORE UPDATE OR DELETE ON route_cost_versions
  FOR EACH ROW EXECUTE FUNCTION gateway_reject_cost_version_change();

ALTER TABLE route_cost_versions DROP CONSTRAINT IF EXISTS route_cost_versions_non_negative;
ALTER TABLE route_cost_versions ADD CONSTRAINT route_cost_versions_non_negative CHECK (
  input >= 0 AND cached_input >= 0 AND cache_write >= 0 AND output >= 0
  AND COALESCE(per_image, 0) >= 0 AND COALESCE(per_audio_second, 0) >= 0
  AND COALESCE(per_video_second, 0) >= 0 AND COALESCE(per_request, 0) >= 0
);

ALTER TABLE provider_routes DROP CONSTRAINT IF EXISTS provider_routes_limits_positive;
ALTER TABLE provider_routes ADD CONSTRAINT provider_routes_limits_positive CHECK (
  first_content_timeout_ms > 0 AND idle_timeout_ms > 0 AND total_timeout_ms > 0
  AND (max_concurrency IS NULL OR max_concurrency > 0)
);

-- ======== apps/api/src/domains/gateway/sql/02-administration.sql (verbatim)
-- Provider administration and rate-limit constraints. Idempotent. Owner: NOVA.

CREATE OR REPLACE FUNCTION gateway_reject_credit_entry_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'provider_credit_entries is append-only: % rejected', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS provider_credit_entries_append_only ON provider_credit_entries;
CREATE TRIGGER provider_credit_entries_append_only
  BEFORE UPDATE OR DELETE ON provider_credit_entries
  FOR EACH ROW EXECUTE FUNCTION gateway_reject_credit_entry_change();

ALTER TABLE provider_credit_entries DROP CONSTRAINT IF EXISTS provider_credit_entries_amounts;
ALTER TABLE provider_credit_entries ADD CONSTRAINT provider_credit_entries_amounts CHECK (
  amount >= 0 AND COALESCE(fees, 0) >= 0
  AND (type <> 'PURCHASE' OR (amount > 0 AND fees IS NOT NULL))
);

ALTER TABLE gateway_rate_limit_rules DROP CONSTRAINT IF EXISTS gateway_rate_limit_rules_valid;
ALTER TABLE gateway_rate_limit_rules ADD CONSTRAINT gateway_rate_limit_rules_valid CHECK (
  "window" IN ('1m', '5m', '1h', '1d', '7d', '30d')
  AND (max_requests IS NOT NULL OR max_tokens IS NOT NULL)
  AND COALESCE(max_requests, 1) > 0 AND COALESCE(max_tokens, 1) > 0
  AND (scope <> 'WORKSPACE' OR target_id IS NULL)
  AND (workspace_id IS NOT NULL OR platform)
);

-- One rule per subject and window for each owner (workspace or platform).
DROP INDEX IF EXISTS gateway_rate_limit_rules_subject;
CREATE UNIQUE INDEX gateway_rate_limit_rules_subject ON gateway_rate_limit_rules
  (COALESCE(workspace_id, ''), scope, COALESCE(target_id, ''), "window", platform);

-- ======== apps/api/src/domains/identity/sql/01-core-constraints.sql (verbatim)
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

-- ======== apps/api/src/domains/identity/sql/02-data-deletion.sql (verbatim)
-- Deletion records: one open or completed record per subject. Idempotent. Owner: ORION.
CREATE UNIQUE INDEX IF NOT EXISTS data_deletions_one_open
  ON data_deletions (subject, subject_id) WHERE status <> 'CANCELLED';

ALTER TABLE data_deletions DROP CONSTRAINT IF EXISTS data_deletions_closed_consistent;
ALTER TABLE data_deletions ADD CONSTRAINT data_deletions_closed_consistent
  CHECK ((status = 'REQUESTED') = (closed_at IS NULL));

-- ======== apps/api/src/domains/studio/sql/01-constraints.sql (verbatim)
-- Studio rules Prisma cannot express. Idempotent. Owner: SOL.

-- At most one answer is being generated per conversation (no two concurrent turns).
CREATE UNIQUE INDEX IF NOT EXISTS studio_messages_one_streaming
  ON studio_messages (conversation_id) WHERE status = 'STREAMING';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_messages_charged_not_negative') THEN
    ALTER TABLE studio_messages
      ADD CONSTRAINT studio_messages_charged_not_negative CHECK (charged_nano_usd IS NULL OR charged_nano_usd >= 0);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_documents_charged_not_negative') THEN
    ALTER TABLE studio_documents
      ADD CONSTRAINT studio_documents_charged_not_negative CHECK (charged_nano_usd IS NULL OR charged_nano_usd >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_media_jobs_charged_not_negative') THEN
    ALTER TABLE studio_media_jobs
      ADD CONSTRAINT studio_media_jobs_charged_not_negative CHECK (charged_nano_usd IS NULL OR charged_nano_usd >= 0);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'studio_assistants_max_cost_positive') THEN
    ALTER TABLE studio_assistants
      ADD CONSTRAINT studio_assistants_max_cost_positive CHECK (max_cost_nano_usd IS NULL OR max_cost_nano_usd > 0);
  END IF;
END $$;

-- ======== apps/api/src/domains/supply/sql/10-inventory.sql (verbatim)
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
ALTER TABLE supply_pool_members ADD CONSTRAINT supply_pool_members_weight CHECK (weight > 0);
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

-- ======== apps/api/src/domains/supply/sql/20-capacity.sql (verbatim)
-- Capacity constraints Prisma cannot express. Idempotent. Owner: VEGA.

ALTER TABLE supply_quota_definitions DROP CONSTRAINT IF EXISTS supply_quota_definitions_valid;
ALTER TABLE supply_quota_definitions ADD CONSTRAINT supply_quota_definitions_valid CHECK (
  allowance >= 0
  AND model_ids IS NOT NULL -- list columns are nullable; NULL would match no model
  AND safety_margin_bps BETWEEN 0 AND 10000
  AND (stale_after_seconds IS NULL OR stale_after_seconds > 0)
  AND (NOT sync_expected OR stale_after_seconds IS NOT NULL)
  AND (renews OR window_kind = 'FIXED')
  AND report_tolerance_bps BETWEEN 0 AND 10000
  AND CASE window_kind
    WHEN 'FIXED' THEN window_seconds IS NOT NULL AND window_seconds > 0 AND anchor_at IS NOT NULL
    WHEN 'ROLLING' THEN window_seconds IS NOT NULL AND bucket_seconds IS NOT NULL
      AND bucket_seconds BETWEEN 1 AND window_seconds
    WHEN 'CALENDAR' THEN calendar_unit IS NOT NULL AND time_zone IS NOT NULL
      AND (anchor_day IS NULL OR anchor_day BETWEEN 1 AND 31)
    ELSE true
  END
);

ALTER TABLE supply_quota_windows DROP CONSTRAINT IF EXISTS supply_quota_windows_non_negative;
ALTER TABLE supply_quota_windows ADD CONSTRAINT supply_quota_windows_non_negative
  CHECK (consumed >= 0 AND reserved >= 0 AND (reported_allowance IS NULL OR reported_allowance >= 0));
ALTER TABLE supply_quota_windows DROP CONSTRAINT IF EXISTS supply_quota_windows_order;
ALTER TABLE supply_quota_windows ADD CONSTRAINT supply_quota_windows_order
  CHECK (ends_at IS NULL OR ends_at > starts_at);
CREATE UNIQUE INDEX IF NOT EXISTS supply_quota_windows_one_current
  ON supply_quota_windows (definition_id) WHERE current;
-- Holds that crossed a window boundary; read by every reserve.
CREATE INDEX IF NOT EXISTS supply_quota_windows_carried
  ON supply_quota_windows (definition_id) WHERE NOT current AND reserved > 0;

ALTER TABLE supply_quota_buckets DROP CONSTRAINT IF EXISTS supply_quota_buckets_non_negative;
ALTER TABLE supply_quota_buckets ADD CONSTRAINT supply_quota_buckets_non_negative CHECK (amount >= 0);

ALTER TABLE supply_capacity_scope_states DROP CONSTRAINT IF EXISTS supply_capacity_scope_states_non_negative;
ALTER TABLE supply_capacity_scope_states ADD CONSTRAINT supply_capacity_scope_states_non_negative
  CHECK (in_flight >= 0);

ALTER TABLE supply_capacity_reservations DROP CONSTRAINT IF EXISTS supply_capacity_reservations_state;
ALTER TABLE supply_capacity_reservations ADD CONSTRAINT supply_capacity_reservations_state CHECK (
  attempt >= 0 AND quota_group_ids IS NOT NULL
  AND (state = 'HELD') = (closed_at IS NULL)
  AND (state IN ('SETTLED', 'RECONCILE')) = (usage_source IS NOT NULL)
);
-- Counted by every reserve through a pool that has a concurrency limit.
CREATE INDEX IF NOT EXISTS supply_capacity_reservations_pool_held
  ON supply_capacity_reservations (pool_id) WHERE state = 'HELD';
ALTER TABLE supply_capacity_reservation_holds DROP CONSTRAINT IF EXISTS supply_capacity_holds_non_negative;
ALTER TABLE supply_capacity_reservation_holds ADD CONSTRAINT supply_capacity_holds_non_negative
  CHECK (amount >= 0 AND (consumed IS NULL OR consumed >= 0)
    AND overflow_amount >= 0 AND (overflow_consumed IS NULL OR overflow_consumed >= 0));

ALTER TABLE supply_enforcement_holds DROP CONSTRAINT IF EXISTS supply_enforcement_holds_lift;
ALTER TABLE supply_enforcement_holds ADD CONSTRAINT supply_enforcement_holds_lift CHECK (
  (lifted_at IS NULL) = (lifted_by_user_id IS NULL) AND (lifted_at IS NULL) = (lift_reason IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS supply_enforcement_holds_one_open
  ON supply_enforcement_holds (scope, scope_id, cause) WHERE lifted_at IS NULL;

CREATE OR REPLACE FUNCTION supply_capacity_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % rejected', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS supply_usage_events_append_only ON supply_usage_events;
CREATE TRIGGER supply_usage_events_append_only BEFORE UPDATE OR DELETE ON supply_usage_events
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();
DROP TRIGGER IF EXISTS supply_quota_snapshots_append_only ON supply_quota_snapshots;
CREATE TRIGGER supply_quota_snapshots_append_only BEFORE UPDATE OR DELETE ON supply_quota_snapshots
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();
DROP TRIGGER IF EXISTS supply_reconciliations_append_only ON supply_reconciliations;
CREATE TRIGGER supply_reconciliations_append_only BEFORE UPDATE OR DELETE ON supply_reconciliations
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();
DROP TRIGGER IF EXISTS supply_enforcement_holds_no_delete ON supply_enforcement_holds;
CREATE TRIGGER supply_enforcement_holds_no_delete BEFORE DELETE ON supply_enforcement_holds
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();
DROP TRIGGER IF EXISTS supply_capacity_reservations_no_delete ON supply_capacity_reservations;
CREATE TRIGGER supply_capacity_reservations_no_delete BEFORE DELETE ON supply_capacity_reservations
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();

-- How usage is counted never changes: old windows would mean something else afterwards.
CREATE OR REPLACE FUNCTION supply_quota_definition_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.scope, NEW.scope_id, NEW.unit, NEW.model_ids, NEW.window_kind, NEW.window_seconds,
      NEW.bucket_seconds, NEW.anchor_at, NEW.calendar_unit, NEW.time_zone, NEW.anchor_day,
      NEW.coefficients, NEW.model_multipliers, NEW.renews, NEW.overflow_metered)
     IS DISTINCT FROM
     (OLD.scope, OLD.scope_id, OLD.unit, OLD.model_ids, OLD.window_kind, OLD.window_seconds,
      OLD.bucket_seconds, OLD.anchor_at, OLD.calendar_unit, OLD.time_zone, OLD.anchor_day,
      OLD.coefficients, OLD.model_multipliers, OLD.renews, OLD.overflow_metered) THEN
    RAISE EXCEPTION 'a quota definition keeps its scope, unit, models and window' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS supply_quota_definitions_guard ON supply_quota_definitions;
CREATE TRIGGER supply_quota_definitions_guard BEFORE UPDATE ON supply_quota_definitions
  FOR EACH ROW EXECUTE FUNCTION supply_quota_definition_guard();

-- ---------------------------------------------------------------- bundles and overflow (Phase 3)

-- A bundle has one window for ever.
CREATE OR REPLACE FUNCTION supply_quota_window_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM supply_quota_definitions d WHERE d.id = NEW.definition_id AND NOT d.renews)
     AND EXISTS (SELECT 1 FROM supply_quota_windows w
                  WHERE w.definition_id = NEW.definition_id AND w.id <> NEW.id) THEN
    RAISE EXCEPTION 'a bundle does not renew' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS supply_quota_windows_bundle ON supply_quota_windows;
CREATE TRIGGER supply_quota_windows_bundle BEFORE INSERT ON supply_quota_windows
  FOR EACH ROW EXECUTE FUNCTION supply_quota_window_guard();

-- The sum may pass the cap: a cost that arose is never dropped. Only a hold is refused.
ALTER TABLE supply_overflow_caps DROP CONSTRAINT IF EXISTS supply_overflow_caps_valid;
ALTER TABLE supply_overflow_caps ADD CONSTRAINT supply_overflow_caps_valid CHECK (
  (cap_cost IS NULL OR cap_cost >= 0) AND held_cost >= 0 AND spent_cost >= 0 AND open_cost >= 0
  AND (scope = 'AGREEMENT') = (cap_cost IS NULL)
  AND (cap_cost IS NULL OR (reason IS NOT NULL AND created_by_user_id IS NOT NULL))
  AND (valid_to IS NULL OR valid_to > valid_from)
  AND (scope <> 'AGREEMENT' OR valid_to IS NULL)
  AND (scope <> 'AGREEMENT' OR archived_at IS NULL) -- its counters last as long as the agreement
);
CREATE UNIQUE INDEX IF NOT EXISTS supply_overflow_caps_one_open
  ON supply_overflow_caps (scope, scope_id) WHERE archived_at IS NULL;
DROP TRIGGER IF EXISTS supply_overflow_caps_no_delete ON supply_overflow_caps;
CREATE TRIGGER supply_overflow_caps_no_delete BEFORE DELETE ON supply_overflow_caps
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();

ALTER TABLE supply_overflow_usages DROP CONSTRAINT IF EXISTS supply_overflow_usages_valid;
ALTER TABLE supply_overflow_usages ADD CONSTRAINT supply_overflow_usages_valid CHECK (
  held_cost >= 0 AND (cost IS NULL OR cost >= 0) AND (open_cost IS NULL OR open_cost >= 0)
  AND cap_ids IS NOT NULL AND cardinality(cap_ids) > 0
  AND (split IS NULL) = (closed_at IS NULL)
  AND (resolved_at IS NULL) = (resolved_by_user_id IS NULL)
  AND (resolved_at IS NULL) = (resolution_reason IS NULL)
  AND CASE split
    WHEN 'NONE' THEN cost IS NOT NULL AND cost = 0 AND open_cost IS NULL AND resolved_at IS NULL
    WHEN 'KNOWN' THEN cost IS NOT NULL AND overflow_usage IS NOT NULL
      AND open_cost IS NULL AND resolved_at IS NULL
    WHEN 'UNKNOWN' THEN open_cost IS NOT NULL AND (cost IS NULL) = (resolved_at IS NULL)
    ELSE cost IS NULL AND open_cost IS NULL AND resolved_at IS NULL
  END
);
DROP TRIGGER IF EXISTS supply_overflow_usages_no_delete ON supply_overflow_usages;
CREATE TRIGGER supply_overflow_usages_no_delete BEFORE DELETE ON supply_overflow_usages
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();

ALTER TABLE supply_overage_controls DROP CONSTRAINT IF EXISTS supply_overage_controls_valid;
ALTER TABLE supply_overage_controls ADD CONSTRAINT supply_overage_controls_valid CHECK (
  valid_until > as_of
  AND (NOT in_force OR kind <> 'SELLER_BALANCE'
       OR (balances IS NOT NULL AND exposure_cost IS NOT NULL AND exposure_cost >= 0))
);
DROP TRIGGER IF EXISTS supply_overage_controls_append_only ON supply_overage_controls;
CREATE TRIGGER supply_overage_controls_append_only BEFORE UPDATE OR DELETE ON supply_overage_controls
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();

-- ======== apps/api/src/domains/supply/sql/30-routing.sql (verbatim)
-- Supply routing constraints Prisma cannot express. Idempotent. Owner: NOVA.

ALTER TABLE supply_incidents DROP CONSTRAINT IF EXISTS supply_incidents_open_key;
ALTER TABLE supply_incidents ADD CONSTRAINT supply_incidents_open_key CHECK (
  (status <> 'RESOLVED') = (open_key IS NOT NULL) AND (status = 'RESOLVED') = (resolved_at IS NOT NULL)
  AND (status <> 'RESOLVED' OR resolved_by_user_id IS NOT NULL)
  AND (status <> 'ACKNOWLEDGED' OR acknowledged_by_user_id IS NOT NULL)
);

ALTER TABLE supply_routing_policies DROP CONSTRAINT IF EXISTS supply_routing_policies_active;
ALTER TABLE supply_routing_policies ADD CONSTRAINT supply_routing_policies_active CHECK (
  (status = 'ACTIVE' AND active_key IS NOT NULL AND active_key = scope::text || ':' || scope_id
     AND activated_at IS NOT NULL)
  OR (status <> 'ACTIVE' AND active_key IS NULL)
);

-- A version that was in force stays as it was: decisions refer to it.
CREATE OR REPLACE FUNCTION supply_routing_policy_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'DRAFT' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'routing policy % was in force and cannot be deleted', OLD.id;
  END IF;
  IF (NEW.scope, NEW.scope_id, NEW.version, NEW.strategy, NEW.config, NEW.note, NEW.created_by_user_id,
      NEW.activated_by_user_id, NEW.activated_at)
     IS DISTINCT FROM
     (OLD.scope, OLD.scope_id, OLD.version, OLD.strategy, OLD.config, OLD.note, OLD.created_by_user_id,
      OLD.activated_by_user_id, OLD.activated_at)
     OR (OLD.status = 'RETIRED' AND NEW.status <> 'RETIRED')
     OR NEW.status = 'DRAFT' THEN
    RAISE EXCEPTION 'routing policy % cannot be changed any more', OLD.id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS supply_routing_policy_immutable ON supply_routing_policies;
CREATE TRIGGER supply_routing_policy_immutable BEFORE UPDATE OR DELETE ON supply_routing_policies
  FOR EACH ROW EXECUTE FUNCTION supply_routing_policy_immutable();

-- The values are SUPPLY_TYPES and COST_BASES of packages/contracts/src/supply.ts.
ALTER TABLE gateway_providers DROP CONSTRAINT IF EXISTS gateway_providers_supply_type;
ALTER TABLE gateway_providers ADD CONSTRAINT gateway_providers_supply_type CHECK (
  supply_type IN ('DIRECT_METERED', 'WHOLESALE_METERED', 'SUBSCRIPTION_CAPACITY',
                  'ENTERPRISE_CAPACITY', 'DEDICATED_CAPACITY', 'SELF_HOSTED')
);
ALTER TABLE gateway_attempts DROP CONSTRAINT IF EXISTS gateway_attempts_cost_basis;
ALTER TABLE gateway_attempts ADD CONSTRAINT gateway_attempts_cost_basis CHECK (
  cost_basis IN ('METERED', 'FIXED_CAPACITY')
);

-- ======== apps/api/src/domains/supply/sql/40-economics.sql (verbatim)
-- Supply economics: rules Prisma cannot express. Owner: TERRA. Idempotent.

-- ---------------------------------------------------------------- append-only tables
CREATE OR REPLACE FUNCTION supply_economics_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % rejected', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'supply_expenses', 'supply_cost_rates', 'supply_revenue_allocations',
    'supply_balance_snapshots', 'supply_balance_lines'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION supply_economics_reject_mutation()',
      t || '_append_only', t);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION supply_economics_reject_mutation()',
      t || '_no_truncate', t);
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------- expenses
ALTER TABLE supply_expenses DROP CONSTRAINT IF EXISTS supply_expenses_format_check;
ALTER TABLE supply_expenses ADD CONSTRAINT supply_expenses_format_check
  CHECK (original_amount ~ '^-?[0-9]{1,18}(\.[0-9]{1,9})?$'
         AND currency ~ '^[A-Z]{3}$'
         AND (currency = 'USD') = (rate_to_usd IS NULL)
         AND (rate_to_usd IS NULL OR rate_to_usd ~ '^[0-9]{1,12}(\.[0-9]{1,18})?$'));

-- PostgreSQL rounds NUMERIC half away from zero, the rule of toNanoUsd() in @muxai/billing.
-- CASE: AND does not guarantee that the format is checked before the cast.
ALTER TABLE supply_expenses DROP CONSTRAINT IF EXISTS supply_expenses_amount_check;
ALTER TABLE supply_expenses ADD CONSTRAINT supply_expenses_amount_check
  CHECK (CASE WHEN original_amount ~ '^-?[0-9]{1,18}(\.[0-9]{1,9})?$'
                   AND COALESCE(rate_to_usd, '1') ~ '^[0-9]{1,12}(\.[0-9]{1,18})?$'
              THEN amount = round(original_amount::numeric * COALESCE(rate_to_usd, '1')::numeric * 1000000000)
              ELSE false END);

ALTER TABLE supply_expenses DROP CONSTRAINT IF EXISTS supply_expenses_sign_check;
ALTER TABLE supply_expenses ADD CONSTRAINT supply_expenses_sign_check
  CHECK (amount <> 0 AND (amount < 0) = ((kind::text IN ('REFUND', 'SUPPLIER_CREDIT')) <> (reversal_of_id IS NOT NULL)));

ALTER TABLE supply_expenses DROP CONSTRAINT IF EXISTS supply_expenses_subject_check;
ALTER TABLE supply_expenses ADD CONSTRAINT supply_expenses_subject_check
  CHECK ((account_id IS NOT NULL OR agreement_id IS NOT NULL)
         AND (term_id IS NULL OR account_id IS NOT NULL));

ALTER TABLE supply_expenses DROP CONSTRAINT IF EXISTS supply_expenses_period_check;
ALTER TABLE supply_expenses ADD CONSTRAINT supply_expenses_period_check
  CHECK ((service_period_start IS NULL) = (service_period_end IS NULL)
         AND (service_period_start IS NULL OR service_period_end > service_period_start)
         AND (recognition::text <> 'STRAIGHT_LINE' OR service_period_start IS NOT NULL));

-- A reversal repeats its original with opposite amounts, so both cancel out at every date.
CREATE OR REPLACE FUNCTION supply_check_expense_reversal() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o supply_expenses%ROWTYPE;
BEGIN
  SELECT * INTO o FROM supply_expenses WHERE id = NEW.reversal_of_id;
  IF NOT FOUND OR o.reversal_of_id IS NOT NULL
     OR (NEW.amount, NEW.original_amount::numeric)
        IS DISTINCT FROM (-o.amount, -(o.original_amount::numeric))
     OR (NEW.kind, NEW.currency, NEW.rate_to_usd, NEW.paid_at, NEW.account_id, NEW.term_id,
         NEW.agreement_id, NEW.service_period_start, NEW.service_period_end, NEW.recognition)
        IS DISTINCT FROM
        (o.kind, o.currency, o.rate_to_usd, o.paid_at, o.account_id, o.term_id,
         o.agreement_id, o.service_period_start, o.service_period_end, o.recognition) THEN
    RAISE EXCEPTION 'a reversal must mirror an entry that is not itself a reversal'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS supply_expenses_reversal ON supply_expenses;
CREATE TRIGGER supply_expenses_reversal BEFORE INSERT ON supply_expenses
  FOR EACH ROW WHEN (NEW.reversal_of_id IS NOT NULL)
  EXECUTE FUNCTION supply_check_expense_reversal();

-- ---------------------------------------------------------------- cost rates
ALTER TABLE supply_cost_rates DROP CONSTRAINT IF EXISTS supply_cost_rates_values_check;
ALTER TABLE supply_cost_rates ADD CONSTRAINT supply_cost_rates_values_check
  CHECK (input >= 0 AND cached_input >= 0 AND cache_write >= 0 AND output >= 0
         AND COALESCE(per_image, 0) >= 0 AND COALESCE(per_audio_second, 0) >= 0
         AND COALESCE(per_video_second, 0) >= 0 AND COALESCE(per_request, 0) >= 0
         AND fee_input >= 0 AND fee_cached_input >= 0 AND fee_cache_write >= 0 AND fee_output >= 0
         AND COALESCE(fee_per_image, 0) >= 0 AND COALESCE(fee_per_audio_second, 0) >= 0
         AND COALESCE(fee_per_video_second, 0) >= 0 AND COALESCE(fee_per_request, 0) >= 0
         AND landed_cost > 0 AND allowance > 0 AND target_utilization_bps BETWEEN 1 AND 10000);
-- The metered rate beyond the prepaid amount is complete or absent.
ALTER TABLE supply_cost_rates DROP CONSTRAINT IF EXISTS supply_cost_rates_overflow_check;
ALTER TABLE supply_cost_rates ADD CONSTRAINT supply_cost_rates_overflow_check
  CHECK (num_nulls(overflow_input, overflow_cached_input, overflow_cache_write, overflow_output) IN (0, 4)
         AND (overflow_input IS NOT NULL
              OR num_nonnulls(overflow_per_image, overflow_per_audio_second, overflow_per_video_second,
                              overflow_per_request) = 0)
         AND LEAST(overflow_input, overflow_cached_input, overflow_cache_write, overflow_output,
                   overflow_per_image, overflow_per_audio_second, overflow_per_video_second,
                   overflow_per_request, 0) = 0);
CREATE UNIQUE INDEX IF NOT EXISTS supply_cost_rates_default_key
  ON supply_cost_rates (version_id) WHERE model_id IS NULL;

-- ---------------------------------------------------------------- allocations
ALTER TABLE supply_revenue_allocations DROP CONSTRAINT IF EXISTS supply_revenue_allocations_values_check;
ALTER TABLE supply_revenue_allocations ADD CONSTRAINT supply_revenue_allocations_values_check
  CHECK (period_end > period_start AND consumed_units >= 0
         AND CASE WHEN line::text = 'USED'
                  THEN model_id IS NOT NULL AND workspace_id IS NOT NULL AND allocated_cost >= 0
                  ELSE model_id IS NULL AND workspace_id IS NULL AND consumed_units = 0
                       AND attributed_revenue = 0 END);
CREATE UNIQUE INDEX IF NOT EXISTS supply_revenue_allocations_line_key
  ON supply_revenue_allocations
  (account_id, period_start, period_end, COALESCE(model_id, ''), COALESCE(workspace_id, ''));

-- ---------------------------------------------------------------- request-level cost (usage_attempts)
ALTER TABLE usage_attempts DROP CONSTRAINT IF EXISTS usage_attempts_allocated_check;
ALTER TABLE usage_attempts ADD CONSTRAINT usage_attempts_allocated_check
  CHECK (allocated_cost IS NULL OR (allocated_cost >= 0 AND cost_basis::text = 'FIXED_CAPACITY'));

-- An attempt is prepaid, or prepaid with a metered part, or undecided. Never booked while undecided.
ALTER TABLE usage_attempts DROP CONSTRAINT IF EXISTS usage_attempts_overflow_check;
ALTER TABLE usage_attempts ADD CONSTRAINT usage_attempts_overflow_check
  CHECK (CASE overflow_split::text
    WHEN 'KNOWN' THEN cost_basis::text = 'FIXED_CAPACITY' AND overflow_usage IS NOT NULL
      AND overflow_unit_costs IS NOT NULL AND overflow_cost IS NOT NULL AND overflow_cost >= 0
      AND supplier_cost IS NOT NULL AND supplier_cost >= overflow_cost AND overflow_exposure IS NULL
      AND overflow_resolved_cost IS NULL
    WHEN 'UNKNOWN' THEN cost_basis::text = 'FIXED_CAPACITY' AND supplier_cost IS NULL
      AND overflow_usage IS NULL AND overflow_cost IS NULL
      AND overflow_exposure IS NOT NULL AND overflow_exposure >= 0
      AND (overflow_resolved_cost IS NULL OR overflow_resolved_cost >= 0)
    ELSE num_nonnulls(overflow_usage, overflow_unit_costs, overflow_cost, overflow_exposure,
                      overflow_resolved_cost) = 0
  END);

-- ---------------------------------------------------------------- seller balances
ALTER TABLE supply_balance_lines DROP CONSTRAINT IF EXISTS supply_balance_lines_format_check;
ALTER TABLE supply_balance_lines ADD CONSTRAINT supply_balance_lines_format_check
  CHECK (currency ~ '^[A-Z]{3}$' AND total ~ '^-?[0-9]{1,30}(\.[0-9]{1,18})?$'
         AND (granted IS NULL OR granted ~ '^-?[0-9]{1,30}(\.[0-9]{1,18})?$')
         AND (topped_up IS NULL OR topped_up ~ '^-?[0-9]{1,30}(\.[0-9]{1,18})?$'));
