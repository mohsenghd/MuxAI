-- CreateEnum
CREATE TYPE "BudgetScope" AS ENUM ('WORKSPACE', 'MEMBER', 'API_KEY');

-- CreateEnum
CREATE TYPE "BudgetPeriod" AS ENUM ('NONE', 'MONTHLY');

-- CreateEnum
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY', 'ANNUAL');

-- CreateEnum
CREATE TYPE "RenewalRule" AS ENUM ('MANUAL', 'INVOICE');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('PENDING_PAYMENT', 'ACTIVE', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "provider_credit_entry_type" AS ENUM ('PURCHASE', 'CONFIRMED_BALANCE');

-- CreateEnum
CREATE TYPE "gateway_limit_scope" AS ENUM ('WORKSPACE', 'MEMBER', 'API_KEY', 'MODEL');

-- CreateEnum
CREATE TYPE "StudioMessageRole" AS ENUM ('USER', 'ASSISTANT');

-- CreateEnum
CREATE TYPE "StudioMessageStatus" AS ENUM ('STREAMING', 'COMPLETE', 'PARTIAL', 'ERROR');

-- CreateEnum
CREATE TYPE "StudioAttachmentStatus" AS ENUM ('EXTRACTED', 'NEEDS_OCR', 'IMAGE', 'FAILED');

-- AlterTable
ALTER TABLE "billing_settings" ADD COLUMN     "payee_account_holder" TEXT,
ADD COLUMN     "payee_account_number" TEXT,
ADD COLUMN     "payee_bank_name" TEXT,
ADD COLUMN     "payee_iban" TEXT,
ADD COLUMN     "seller_address" TEXT,
ADD COLUMN     "seller_legal_name" TEXT,
ADD COLUMN     "seller_tax_id" TEXT;

-- AlterTable
ALTER TABLE "gateway_attempts" ADD COLUMN     "error_code" TEXT,
ADD COLUMN     "error_detail" TEXT,
ADD COLUMN     "supplier_cost" BIGINT;

-- AlterTable
ALTER TABLE "gateway_providers" ADD COLUMN     "credential_hints" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "credentials_updated_at" TIMESTAMPTZ(3),
ADD COLUMN     "health_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "low_balance_since" TIMESTAMPTZ(3),
ADD COLUMN     "low_balance_threshold" BIGINT,
ADD COLUMN     "renewal_date" DATE;

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "interval" "BillingInterval",
ADD COLUMN     "invoice_parties" JSONB,
ADD COLUMN     "plan_version_id" TEXT,
ADD COLUMN     "proof_content_type" TEXT,
ADD COLUMN     "proof_file_name" TEXT;

-- AlterTable
ALTER TABLE "price_entries" ADD COLUMN     "withdrawn" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "provider_routes" ADD COLUMN     "context_window" INTEGER;

-- AlterTable
ALTER TABLE "reservations" ADD COLUMN     "allowance_meter_id" TEXT,
ADD COLUMN     "budget_ids" TEXT[];

-- AlterTable
ALTER TABLE "route_cost_versions" ADD COLUMN     "fee_bps" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "supplier_prices" JSONB;

-- AlterTable
ALTER TABLE "usage_records" ADD COLUMN     "refunded" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "refunded_paid" BIGINT NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "budgets" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "scope" "BudgetScope" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "limit_amount" BIGINT,
    "period" "BudgetPeriod" NOT NULL DEFAULT 'NONE',
    "period_start" TIMESTAMPTZ(3) NOT NULL,
    "consumed" BIGINT NOT NULL DEFAULT 0,
    "reserved" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "budgets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plans" (
    "id" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "current_version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_versions" (
    "id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "monthly_price" BIGINT,
    "annual_price" BIGINT,
    "seat_count" INTEGER NOT NULL,
    "allowance_per_seat" BIGINT NOT NULL,
    "all_models" BOOLEAN NOT NULL,
    "allowed_models" TEXT[],
    "rate_limits" JSONB NOT NULL,
    "tools" TEXT[],
    "renewal_rule" "RenewalRule" NOT NULL,
    "api_credit_grant" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "created_by_user_id" TEXT,

    CONSTRAINT "plan_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "plan_version_id" TEXT NOT NULL,
    "interval" "BillingInterval" NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "starts_at" TIMESTAMPTZ(3),
    "ends_at" TIMESTAMPTZ(3),
    "cancel_at_period_end" BOOLEAN NOT NULL DEFAULT false,
    "cancelled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_terms" (
    "id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "plan_version_id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "interval" "BillingInterval" NOT NULL,
    "amount" BIGINT NOT NULL,
    "anchor_at" TIMESTAMPTZ(3) NOT NULL,
    "start_month" INTEGER NOT NULL,
    "months" INTEGER NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "cancelled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subscription_terms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_seats" (
    "id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "user_id" TEXT,
    "assigned_at" TIMESTAMPTZ(3),

    CONSTRAINT "subscription_seats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "allowance_meters" (
    "id" TEXT NOT NULL,
    "seat_id" TEXT NOT NULL,
    "period_start" TIMESTAMPTZ(3) NOT NULL,
    "period_end" TIMESTAMPTZ(3) NOT NULL,
    "limit_amount" BIGINT NOT NULL,
    "consumed" BIGINT NOT NULL DEFAULT 0,
    "reserved" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "allowance_meters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_credit_entries" (
    "id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "type" "provider_credit_entry_type" NOT NULL,
    "amount" BIGINT NOT NULL,
    "fees" BIGINT,
    "reference" TEXT,
    "note" TEXT,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_credit_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_routing_settings" (
    "id" TEXT NOT NULL,
    "cost_weight" INTEGER NOT NULL,
    "reliability_weight" INTEGER NOT NULL,
    "latency_weight" INTEGER NOT NULL,
    "capacity_weight" INTEGER NOT NULL,
    "balance_tolerance" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gateway_routing_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_rate_limit_rules" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT,
    "scope" "gateway_limit_scope" NOT NULL,
    "target_id" TEXT,
    "window" TEXT NOT NULL,
    "max_requests" BIGINT,
    "max_tokens" BIGINT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "platform" BOOLEAN NOT NULL DEFAULT false,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gateway_rate_limit_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_conversations" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "model" TEXT NOT NULL,
    "system_instructions" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "last_message_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "studio_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_messages" (
    "id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "role" "StudioMessageRole" NOT NULL,
    "content" JSONB NOT NULL,
    "reasoning" TEXT,
    "status" "StudioMessageStatus" NOT NULL,
    "model" TEXT,
    "demo" BOOLEAN NOT NULL DEFAULT false,
    "input_tokens" INTEGER,
    "cached_input_tokens" INTEGER,
    "cache_write_tokens" INTEGER,
    "output_tokens" INTEGER,
    "reasoning_tokens" INTEGER,
    "usage_source" TEXT,
    "charged_nano_usd" BIGINT,
    "request_id" TEXT,
    "error_code" TEXT,
    "finish_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "studio_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_attachments" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "message_id" TEXT,
    "object_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "media_type" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "text_status" "StudioAttachmentStatus" NOT NULL,
    "extracted_text" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "studio_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "budgets_workspace_id_scope_scope_id_key" ON "budgets"("workspace_id", "scope", "scope_id");

-- CreateIndex
CREATE UNIQUE INDEX "plan_versions_plan_id_version_key" ON "plan_versions"("plan_id", "version");

-- CreateIndex
CREATE INDEX "subscriptions_workspace_id_created_at_idx" ON "subscriptions"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "subscriptions_status_ends_at_idx" ON "subscriptions"("status", "ends_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_terms_payment_id_key" ON "subscription_terms"("payment_id");

-- CreateIndex
CREATE INDEX "subscription_terms_subscription_id_starts_at_idx" ON "subscription_terms"("subscription_id", "starts_at");

-- CreateIndex
CREATE INDEX "subscription_terms_workspace_id_idx" ON "subscription_terms"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_seats_subscription_id_position_key" ON "subscription_seats"("subscription_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_seats_workspace_id_user_id_key" ON "subscription_seats"("workspace_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "allowance_meters_seat_id_period_start_key" ON "allowance_meters"("seat_id", "period_start");

-- CreateIndex
CREATE INDEX "provider_credit_entries_provider_id_occurred_at_idx" ON "provider_credit_entries"("provider_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "gateway_rate_limit_rules_workspace_id_idx" ON "gateway_rate_limit_rules"("workspace_id");

-- CreateIndex
CREATE INDEX "studio_conversations_workspace_id_user_id_last_message_at_idx" ON "studio_conversations"("workspace_id", "user_id", "last_message_at");

-- CreateIndex
CREATE INDEX "studio_messages_workspace_id_user_id_idx" ON "studio_messages"("workspace_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "studio_messages_conversation_id_seq_key" ON "studio_messages"("conversation_id", "seq");

-- CreateIndex
CREATE INDEX "studio_attachments_workspace_id_user_id_conversation_id_idx" ON "studio_attachments"("workspace_id", "user_id", "conversation_id");

-- CreateIndex
CREATE INDEX "payments_subscription_id_idx" ON "payments"("subscription_id");

-- CreateIndex
CREATE INDEX "reservations_allowance_meter_id_status_idx" ON "reservations"("allowance_meter_id", "status");

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_allowance_meter_id_fkey" FOREIGN KEY ("allowance_meter_id") REFERENCES "allowance_meters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_plan_version_id_fkey" FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plan_versions" ADD CONSTRAINT "plan_versions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_version_id_fkey" FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_terms" ADD CONSTRAINT "subscription_terms_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_terms" ADD CONSTRAINT "subscription_terms_plan_version_id_fkey" FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_terms" ADD CONSTRAINT "subscription_terms_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_seats" ADD CONSTRAINT "subscription_seats_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "allowance_meters" ADD CONSTRAINT "allowance_meters_seat_id_fkey" FOREIGN KEY ("seat_id") REFERENCES "subscription_seats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_credit_entries" ADD CONSTRAINT "provider_credit_entries_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "gateway_providers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_messages" ADD CONSTRAINT "studio_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "studio_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_attachments" ADD CONSTRAINT "studio_attachments_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "studio_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_attachments" ADD CONSTRAINT "studio_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "studio_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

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
    'plan_versions'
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
