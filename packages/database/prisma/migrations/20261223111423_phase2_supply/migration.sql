-- CreateEnum
CREATE TYPE "UsageCostBasis" AS ENUM ('METERED', 'FIXED_CAPACITY');

-- CreateEnum
CREATE TYPE "supply_quota_scope" AS ENUM ('ACCOUNT', 'QUOTA_GROUP', 'AGREEMENT');

-- CreateEnum
CREATE TYPE "supply_quota_unit" AS ENUM ('REQUESTS', 'TOKENS_TOTAL', 'TOKENS_INPUT', 'TOKENS_OUTPUT', 'INFERENCE_UNITS', 'IMAGES', 'AUDIO_MS', 'VIDEO_MS', 'CREDITS', 'CUSTOM');

-- CreateEnum
CREATE TYPE "supply_quota_window_kind" AS ENUM ('FIXED', 'ROLLING', 'CALENDAR', 'SUPPLIER_SCHEDULE');

-- CreateEnum
CREATE TYPE "supply_quota_calendar_unit" AS ENUM ('DAY', 'WEEK', 'MONTH');

-- CreateEnum
CREATE TYPE "supply_quota_stale_policy" AS ENUM ('REDUCE_WHEN_STALE', 'BLOCK_WHEN_STALE');

-- CreateEnum
CREATE TYPE "supply_usage_source" AS ENUM ('SUPPLIER_REPORTED', 'MANUALLY_CONFIRMED', 'MEASURED', 'ESTIMATED');

-- CreateEnum
CREATE TYPE "supply_capacity_state" AS ENUM ('HELD', 'SETTLED', 'RELEASED', 'RECONCILE');

-- CreateEnum
CREATE TYPE "supply_usage_event_kind" AS ENUM ('USAGE', 'RECOVERED', 'REVERSAL');

-- CreateEnum
CREATE TYPE "supply_quota_snapshot_outcome" AS ENUM ('ADOPTED', 'KEPT_HIGHER', 'OUTDATED', 'UNMATCHED', 'EXHAUSTED');

-- CreateEnum
CREATE TYPE "supply_reconciliation_kind" AS ENUM ('SUPPLIER_REPORT', 'MANUAL', 'LATE_SETTLEMENT');

-- CreateEnum
CREATE TYPE "supply_enforcement_hold_cause" AS ENUM ('AUTHENTICATION', 'POLICY_RESTRICTION', 'OPERATOR');

-- CreateEnum
CREATE TYPE "SupplyExpenseKind" AS ENUM ('PURCHASE', 'RENEWAL', 'PROCUREMENT_TAX', 'VERIFICATION', 'TRANSFER_FEE', 'OTHER_FEE', 'INCREMENTAL_USAGE', 'REFUND', 'SUPPLIER_CREDIT');

-- CreateEnum
CREATE TYPE "SupplyExpenseRecognition" AS ENUM ('STRAIGHT_LINE', 'IMMEDIATE');

-- CreateEnum
CREATE TYPE "SupplyAllocationLine" AS ENUM ('USED', 'UNUSED');

-- CreateEnum
CREATE TYPE "supplier_agreement_status" AS ENUM ('DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'EXPIRED', 'SUSPENDED', 'TERMINATED');

-- CreateEnum
CREATE TYPE "supply_capacity_sharing" AS ENUM ('NONE', 'WITHIN_POOL', 'UNRESTRICTED');

-- CreateEnum
CREATE TYPE "supply_customer_scope" AS ENUM ('ANY', 'RESTRICTED');

-- CreateEnum
CREATE TYPE "supply_account_state" AS ENUM ('PENDING_SETUP', 'PENDING_VERIFICATION', 'READY', 'ACTIVE', 'LIMITED', 'QUOTA_EXHAUSTED', 'AWAITING_RESET', 'DEGRADED', 'MAINTENANCE', 'EXPIRING', 'EXPIRED', 'SUSPENDED', 'DISABLED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "supply_credential_kind" AS ENUM ('API_KEY', 'OAUTH_CLIENT', 'SERVICE_ACCOUNT', 'DOCUMENTED_TOKEN');

-- CreateEnum
CREATE TYPE "supply_pool_status" AS ENUM ('ACTIVE', 'PAUSED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "supply_billing_cycle" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUAL', 'CUSTOM');

-- CreateEnum
CREATE TYPE "supply_incident_status" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "supply_routing_policy_status" AS ENUM ('DRAFT', 'ACTIVE', 'RETIRED');

-- CreateEnum
CREATE TYPE "supply_routing_policy_scope" AS ENUM ('POOL', 'MODEL');

-- CreateEnum
CREATE TYPE "supply_routing_outcome" AS ENUM ('SERVED', 'FAILED', 'NO_ROUTE');

-- AlterEnum
ALTER TYPE "gateway_request_status" ADD VALUE 'INTERRUPTED';

-- AlterEnum
ALTER TYPE "gateway_settlement_state" ADD VALUE 'UNKNOWN';

-- AlterTable
ALTER TABLE "api_keys" ADD COLUMN     "pepper_id" TEXT;

-- AlterTable
ALTER TABLE "billing_settings" ADD COLUMN     "budget_alert_percents" INTEGER[] DEFAULT ARRAY[70, 90, 100]::INTEGER[],
ADD COLUMN     "margin_warning_bps" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "toman_rate_notice_hours" INTEGER NOT NULL DEFAULT 4,
ADD COLUMN     "toman_rate_set_at" TIMESTAMPTZ(3),
ADD COLUMN     "toman_rate_valid_hours" INTEGER NOT NULL DEFAULT 24,
ADD COLUMN     "wallet_alert_percents" INTEGER[] DEFAULT ARRAY[70, 90, 100]::INTEGER[];

-- AlterTable
ALTER TABLE "gateway_attempts" ADD COLUMN     "capacity_reservation_id" TEXT,
ADD COLUMN     "cost_basis" TEXT NOT NULL DEFAULT 'METERED',
ADD COLUMN     "cost_rate_id" TEXT,
ADD COLUMN     "failure_class" TEXT,
ADD COLUMN     "incremental_unit_costs" JSONB,
ADD COLUMN     "planning_unit_costs" JSONB,
ADD COLUMN     "pool_id" TEXT,
ADD COLUMN     "supply_account_id" TEXT;

-- AlterTable
ALTER TABLE "gateway_providers" ADD COLUMN     "supplier_id" TEXT,
ADD COLUMN     "supply_agreement_id" TEXT,
ADD COLUMN     "supply_type" TEXT NOT NULL DEFAULT 'DIRECT_METERED';

-- AlterTable
ALTER TABLE "gateway_requests" ADD COLUMN     "charged" BIGINT;

-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "second_factor_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "usage_attempts" ADD COLUMN     "allocated_cost" BIGINT,
ADD COLUMN     "cost_basis" "UsageCostBasis" NOT NULL DEFAULT 'METERED',
ADD COLUMN     "cost_rate_id" TEXT,
ADD COLUMN     "supply_account_id" TEXT;

-- CreateTable
CREATE TABLE "second_factors" (
    "user_id" TEXT NOT NULL,
    "encrypted_secret" BYTEA NOT NULL,
    "last_step" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3),

    CONSTRAINT "second_factors_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "recovery_codes" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_idempotency_keys" (
    "workspace_id" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gateway_idempotency_keys_pkey" PRIMARY KEY ("workspace_id","key_hash")
);

-- CreateTable
CREATE TABLE "supply_quota_definitions" (
    "id" TEXT NOT NULL,
    "scope" "supply_quota_scope" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "label" TEXT,
    "unit" "supply_quota_unit" NOT NULL,
    "model_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "window_kind" "supply_quota_window_kind" NOT NULL,
    "window_seconds" INTEGER,
    "bucket_seconds" INTEGER,
    "anchor_at" TIMESTAMPTZ(3),
    "calendar_unit" "supply_quota_calendar_unit",
    "time_zone" TEXT,
    "anchor_day" INTEGER,
    "next_reset_at" TIMESTAMPTZ(3),
    "allowance" BIGINT NOT NULL,
    "coefficients" JSONB NOT NULL DEFAULT '{}',
    "model_multipliers" JSONB NOT NULL DEFAULT '{}',
    "supplier_key" TEXT,
    "sync_expected" BOOLEAN NOT NULL DEFAULT false,
    "stale_after_seconds" INTEGER,
    "stale_policy" "supply_quota_stale_policy" NOT NULL DEFAULT 'REDUCE_WHEN_STALE',
    "safety_margin_bps" INTEGER NOT NULL DEFAULT 2000,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "archived_at" TIMESTAMPTZ(3),

    CONSTRAINT "supply_quota_definitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_quota_windows" (
    "id" TEXT NOT NULL,
    "definition_id" TEXT NOT NULL,
    "current" BOOLEAN NOT NULL DEFAULT true,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3),
    "consumed" BIGINT NOT NULL DEFAULT 0,
    "reserved" BIGINT NOT NULL DEFAULT 0,
    "usage_source" "supply_usage_source" NOT NULL DEFAULT 'MEASURED',
    "last_sync_at" TIMESTAMPTZ(3),
    "reported_allowance" BIGINT,
    "exhausted_at" TIMESTAMPTZ(3),
    "exhausted_until" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_quota_windows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_quota_buckets" (
    "window_id" TEXT NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "amount" BIGINT NOT NULL,
    "usage_source" "supply_usage_source" NOT NULL,

    CONSTRAINT "supply_quota_buckets_pkey" PRIMARY KEY ("window_id","starts_at")
);

-- CreateTable
CREATE TABLE "supply_capacity_scope_states" (
    "scope" "supply_quota_scope" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "in_flight" INTEGER NOT NULL DEFAULT 0,
    "exhausted_until" TIMESTAMPTZ(3),

    CONSTRAINT "supply_capacity_scope_states_pkey" PRIMARY KEY ("scope","scope_id")
);

-- CreateTable
CREATE TABLE "supply_capacity_reservations" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "account_id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "quota_group_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pool_id" TEXT,
    "provider_id" TEXT NOT NULL,
    "route_id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "estimate" JSONB NOT NULL,
    "state" "supply_capacity_state" NOT NULL DEFAULT 'HELD',
    "state_reason" TEXT,
    "usage_source" "supply_usage_source",
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "dispatched_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "supply_capacity_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_capacity_reservation_holds" (
    "reservation_id" TEXT NOT NULL,
    "definition_id" TEXT NOT NULL,
    "window_id" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "consumed" BIGINT,
    "usage_source" "supply_usage_source",
    "counted_window_id" TEXT,
    "counted_bucket_at" TIMESTAMPTZ(3),
    "counted_at" TIMESTAMPTZ(3),

    CONSTRAINT "supply_capacity_reservation_holds_pkey" PRIMARY KEY ("reservation_id","definition_id")
);

-- CreateTable
CREATE TABLE "supply_usage_events" (
    "id" TEXT NOT NULL,
    "reservation_id" TEXT NOT NULL,
    "kind" "supply_usage_event_kind" NOT NULL,
    "request_id" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "account_id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "pool_id" TEXT,
    "provider_id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "requests" BIGINT NOT NULL,
    "input_tokens" BIGINT NOT NULL,
    "cached_input_tokens" BIGINT NOT NULL,
    "cache_write_tokens" BIGINT NOT NULL,
    "output_tokens" BIGINT NOT NULL,
    "images" BIGINT NOT NULL,
    "audio_ms" BIGINT NOT NULL,
    "video_ms" BIGINT NOT NULL,
    "usage_source" "supply_usage_source" NOT NULL,
    "upper_bound" BOOLEAN NOT NULL DEFAULT false,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_quota_snapshots" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "definition_id" TEXT,
    "window_id" TEXT,
    "supplier_key" TEXT,
    "unit" "supply_quota_unit",
    "model_id" TEXT,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "usage_source" "supply_usage_source" NOT NULL,
    "allowance" BIGINT,
    "consumed" BIGINT,
    "resets_at" TIMESTAMPTZ(3),
    "reported_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "outcome" "supply_quota_snapshot_outcome" NOT NULL,
    "operator_user_id" TEXT,
    "reason" TEXT,

    CONSTRAINT "supply_quota_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_reconciliations" (
    "id" TEXT NOT NULL,
    "kind" "supply_reconciliation_kind" NOT NULL,
    "definition_id" TEXT NOT NULL,
    "window_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "reservation_id" TEXT,
    "previous_consumed" BIGINT NOT NULL,
    "previous_usage_source" "supply_usage_source" NOT NULL,
    "reported_consumed" BIGINT NOT NULL,
    "usage_source" "supply_usage_source" NOT NULL,
    "resulting_consumed" BIGINT NOT NULL,
    "adopted" BOOLEAN NOT NULL,
    "as_of" TIMESTAMPTZ(3) NOT NULL,
    "operator_user_id" TEXT,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_reconciliations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_enforcement_holds" (
    "id" TEXT NOT NULL,
    "scope" "supply_quota_scope" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "cause" "supply_enforcement_hold_cause" NOT NULL,
    "origin_account_id" TEXT,
    "origin_agreement_id" TEXT,
    "origin_quota_group_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "incident_id" TEXT,
    "detail" TEXT NOT NULL,
    "placed_at" TIMESTAMPTZ(3) NOT NULL,
    "lifted_at" TIMESTAMPTZ(3),
    "lifted_by_user_id" TEXT,
    "lift_reason" TEXT,

    CONSTRAINT "supply_enforcement_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_expenses" (
    "id" TEXT NOT NULL,
    "kind" "SupplyExpenseKind" NOT NULL,
    "original_amount" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "rate_to_usd" TEXT,
    "amount" BIGINT NOT NULL,
    "paid_at" TIMESTAMPTZ(3) NOT NULL,
    "account_id" TEXT,
    "term_id" TEXT,
    "agreement_id" TEXT,
    "service_period_start" TIMESTAMPTZ(3),
    "service_period_end" TIMESTAMPTZ(3),
    "recognition" "SupplyExpenseRecognition" NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "reversal_of_id" TEXT,
    "recorded_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supply_expenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_cost_rates" (
    "id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "sequence" BIGSERIAL NOT NULL,
    "account_id" TEXT NOT NULL,
    "model_id" TEXT,
    "input" BIGINT NOT NULL,
    "cached_input" BIGINT NOT NULL,
    "cache_write" BIGINT NOT NULL,
    "output" BIGINT NOT NULL,
    "per_image" BIGINT,
    "per_audio_second" BIGINT,
    "per_video_second" BIGINT,
    "per_request" BIGINT,
    "fee_input" BIGINT NOT NULL DEFAULT 0,
    "fee_cached_input" BIGINT NOT NULL DEFAULT 0,
    "fee_cache_write" BIGINT NOT NULL DEFAULT 0,
    "fee_output" BIGINT NOT NULL DEFAULT 0,
    "fee_per_image" BIGINT,
    "fee_per_audio_second" BIGINT,
    "fee_per_video_second" BIGINT,
    "fee_per_request" BIGINT,
    "overridden" BOOLEAN NOT NULL DEFAULT false,
    "term_id" TEXT NOT NULL,
    "landed_cost" BIGINT NOT NULL,
    "allowance" BIGINT NOT NULL,
    "allowance_unit" TEXT NOT NULL,
    "target_utilization_bps" INTEGER NOT NULL,
    "valid_from" TIMESTAMPTZ(3) NOT NULL,
    "note" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supply_cost_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_revenue_allocations" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "period_start" TIMESTAMPTZ(3) NOT NULL,
    "period_end" TIMESTAMPTZ(3) NOT NULL,
    "line" "SupplyAllocationLine" NOT NULL,
    "model_id" TEXT,
    "workspace_id" TEXT,
    "unit" TEXT NOT NULL,
    "consumed_units" BIGINT NOT NULL DEFAULT 0,
    "allocated_cost" BIGINT NOT NULL,
    "attributed_revenue" BIGINT NOT NULL DEFAULT 0,
    "closed_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supply_revenue_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suppliers" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "internal_reference" TEXT,
    "website" TEXT,
    "category" TEXT,
    "integration_type" TEXT,
    "supported_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "contact_reference" TEXT,
    "billing_currency" TEXT NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_agreements" (
    "id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "supplier_agreement_status" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "valid_from" TIMESTAMPTZ(3),
    "valid_to" TIMESTAMPTZ(3),
    "api_distribution_allowed" BOOLEAN NOT NULL DEFAULT false,
    "studio_use_allowed" BOOLEAN NOT NULL DEFAULT false,
    "capacity_sharing" "supply_capacity_sharing" NOT NULL DEFAULT 'NONE',
    "customer_scope" "supply_customer_scope" NOT NULL DEFAULT 'RESTRICTED',
    "permitted_segments" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "permitted_workspace_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "data_requirements" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "authorized_use_cases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "permitted_routing_strategies" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "geographic_availability" TEXT,
    "document_ref" TEXT,
    "notes" TEXT,
    "current_approval_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supplier_agreements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_agreement_approvals" (
    "id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "agreement_version" INTEGER NOT NULL,
    "document_ref" TEXT NOT NULL,
    "attestation" TEXT NOT NULL,
    "approved_by_user_id" TEXT NOT NULL,
    "approved_by_name" TEXT NOT NULL,
    "approved_at" TIMESTAMPTZ(3) NOT NULL,
    "terms" JSONB NOT NULL,

    CONSTRAINT "supplier_agreement_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_plans" (
    "id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "billing_cycle" "supply_billing_cycle" NOT NULL,
    "cycle_days" INTEGER,
    "list_price" DECIMAL(30,9),
    "currency" TEXT NOT NULL,
    "supported_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "modalities" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "quota_template" JSONB NOT NULL DEFAULT '[]',
    "notes" TEXT,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_accounts" (
    "id" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "plan_id" TEXT,
    "provider_id" TEXT NOT NULL,
    "supply_type" TEXT NOT NULL,
    "credential_id" TEXT,
    "supplier_account_reference" TEXT,
    "masked_email" TEXT,
    "state" "supply_account_state" NOT NULL DEFAULT 'PENDING_SETUP',
    "state_changed_at" TIMESTAMPTZ(3) NOT NULL,
    "routing_enabled" BOOLEAN NOT NULL DEFAULT false,
    "dedicated_workspace_id" TEXT,
    "quota_group_id" TEXT,
    "max_concurrency" INTEGER,
    "models_restricted" BOOLEAN NOT NULL DEFAULT false,
    "supported_model_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "modalities" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "auto_renewal" BOOLEAN NOT NULL DEFAULT false,
    "renewal_date" DATE,
    "activated_at" TIMESTAMPTZ(3),
    "last_verified_at" TIMESTAMPTZ(3),
    "last_verification_ok" BOOLEAN,
    "last_quota_sync_at" TIMESTAMPTZ(3),
    "own_warning_days" BOOLEAN NOT NULL DEFAULT false,
    "warning_days" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "notes" TEXT,
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_terms" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "purchased_at" TIMESTAMPTZ(3) NOT NULL,
    "currency" TEXT NOT NULL,
    "rate_to_usd" DECIMAL(30,12) NOT NULL,
    "price" DECIMAL(30,9) NOT NULL,
    "procurement_tax" DECIMAL(30,9) NOT NULL DEFAULT 0,
    "initial_verification" DECIMAL(30,9) NOT NULL DEFAULT 0,
    "repeated_verification" DECIMAL(30,9) NOT NULL DEFAULT 0,
    "other_costs" DECIMAL(30,9) NOT NULL DEFAULT 0,
    "landed_cost" BIGINT NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supply_terms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_credentials" (
    "id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "kind" "supply_credential_kind" NOT NULL,
    "encrypted_secret" BYTEA NOT NULL,
    "last4" TEXT,
    "updated_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_pools" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "supply_pool_status" NOT NULL DEFAULT 'ACTIVE',
    "dedicated_workspace_id" TEXT,
    "shared_overflow_allowed" BOOLEAN NOT NULL DEFAULT false,
    "workspaces_restricted" BOOLEAN NOT NULL DEFAULT false,
    "authorized_workspace_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "models_restricted" BOOLEAN NOT NULL DEFAULT false,
    "model_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "eligible_supplier_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "priority" INTEGER NOT NULL DEFAULT 100,
    "max_concurrency" INTEGER,
    "allow_degraded" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_pools_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_pool_members" (
    "pool_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_pool_members_pkey" PRIMARY KEY ("pool_id","account_id")
);

-- CreateTable
CREATE TABLE "supply_quota_groups" (
    "id" TEXT NOT NULL,
    "agreement_id" TEXT NOT NULL,
    "parent_group_id" TEXT,
    "name" TEXT NOT NULL,
    "max_concurrency" INTEGER,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_quota_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_workspace_profiles" (
    "workspace_id" TEXT NOT NULL,
    "segment" TEXT,
    "data_tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dedicated_mode" TEXT NOT NULL DEFAULT 'SHARED_ONLY',
    "updated_by_user_id" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_workspace_profiles_pkey" PRIMARY KEY ("workspace_id")
);

-- CreateTable
CREATE TABLE "supply_account_events" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "from_state" "supply_account_state",
    "to_state" "supply_account_state" NOT NULL,
    "cause_kind" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "reason" TEXT NOT NULL,
    "incident_id" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_account_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_expiry_notices" (
    "term_id" TEXT NOT NULL,
    "threshold_days" INTEGER NOT NULL,
    "announced" BOOLEAN NOT NULL,
    "days_left" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "delivered_at" TIMESTAMPTZ(3),

    CONSTRAINT "supply_expiry_notices_pkey" PRIMARY KEY ("term_id","threshold_days")
);

-- CreateTable
CREATE TABLE "supply_inventory_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "warning_days" INTEGER[],
    "updated_by_user_id" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_inventory_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_incidents" (
    "id" TEXT NOT NULL,
    "account_id" TEXT,
    "agreement_id" TEXT,
    "provider_id" TEXT,
    "failure_class" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "model_id" TEXT,
    "detail" TEXT NOT NULL,
    "request_id" TEXT,
    "status" "supply_incident_status" NOT NULL DEFAULT 'OPEN',
    "open_key" TEXT,
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "opened_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "acknowledged_at" TIMESTAMPTZ(3),
    "acknowledged_by_user_id" TEXT,
    "resolved_at" TIMESTAMPTZ(3),
    "resolved_by_user_id" TEXT,
    "resolution" TEXT,

    CONSTRAINT "supply_incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_routing_policies" (
    "id" TEXT NOT NULL,
    "scope" "supply_routing_policy_scope" NOT NULL,
    "scope_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "strategy" TEXT NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "note" TEXT,
    "status" "supply_routing_policy_status" NOT NULL DEFAULT 'DRAFT',
    "active_key" TEXT,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "activated_by_user_id" TEXT,
    "activated_at" TIMESTAMPTZ(3),
    "retired_at" TIMESTAMPTZ(3),

    CONSTRAINT "supply_routing_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_routing_decisions" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "outcome" "supply_routing_outcome" NOT NULL,
    "hybrid_policy" TEXT NOT NULL,
    "model_policy_id" TEXT,
    "model_policy_version" INTEGER,
    "pool_policies" JSONB NOT NULL,
    "candidates" JSONB NOT NULL,
    "omitted" INTEGER NOT NULL DEFAULT 0,
    "chosen_route_id" TEXT,
    "chosen_account_id" TEXT,
    "chosen_pool_id" TEXT,
    "attempts" INTEGER NOT NULL,
    "failovers" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supply_routing_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supply_source_checks" (
    "account_id" TEXT NOT NULL,
    "checked_at" TIMESTAMPTZ(3) NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "failure_class" TEXT,
    "detail" TEXT,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "last_success_at" TIMESTAMPTZ(3),
    "degraded" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "supply_source_checks_pkey" PRIMARY KEY ("account_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "recovery_codes_code_hash_key" ON "recovery_codes"("code_hash");

-- CreateIndex
CREATE INDEX "recovery_codes_user_id_idx" ON "recovery_codes"("user_id");

-- CreateIndex
CREATE INDEX "gateway_idempotency_keys_expires_at_idx" ON "gateway_idempotency_keys"("expires_at");

-- CreateIndex
CREATE INDEX "supply_quota_definitions_scope_scope_id_idx" ON "supply_quota_definitions"("scope", "scope_id");

-- CreateIndex
CREATE INDEX "supply_quota_definitions_created_at_id_idx" ON "supply_quota_definitions"("created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_quota_windows_definition_id_starts_at_key" ON "supply_quota_windows"("definition_id", "starts_at");

-- CreateIndex
CREATE INDEX "supply_capacity_reservations_state_expires_at_idx" ON "supply_capacity_reservations"("state", "expires_at");

-- CreateIndex
CREATE INDEX "supply_capacity_reservations_account_id_state_idx" ON "supply_capacity_reservations"("account_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "supply_capacity_reservations_request_id_attempt_key" ON "supply_capacity_reservations"("request_id", "attempt");

-- CreateIndex
CREATE INDEX "supply_capacity_reservation_holds_window_id_idx" ON "supply_capacity_reservation_holds"("window_id");

-- CreateIndex
CREATE INDEX "supply_capacity_reservation_holds_counted_window_id_counted_idx" ON "supply_capacity_reservation_holds"("counted_window_id", "counted_at");

-- CreateIndex
CREATE INDEX "supply_usage_events_account_id_occurred_at_idx" ON "supply_usage_events"("account_id", "occurred_at");

-- CreateIndex
CREATE INDEX "supply_usage_events_occurred_at_idx" ON "supply_usage_events"("occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "supply_usage_events_reservation_id_kind_key" ON "supply_usage_events"("reservation_id", "kind");

-- CreateIndex
CREATE INDEX "supply_quota_snapshots_account_id_received_at_id_idx" ON "supply_quota_snapshots"("account_id", "received_at", "id");

-- CreateIndex
CREATE INDEX "supply_quota_snapshots_definition_id_received_at_idx" ON "supply_quota_snapshots"("definition_id", "received_at");

-- CreateIndex
CREATE INDEX "supply_reconciliations_definition_id_created_at_idx" ON "supply_reconciliations"("definition_id", "created_at");

-- CreateIndex
CREATE INDEX "supply_reconciliations_created_at_id_idx" ON "supply_reconciliations"("created_at", "id");

-- CreateIndex
CREATE INDEX "supply_enforcement_holds_scope_scope_id_idx" ON "supply_enforcement_holds"("scope", "scope_id");

-- CreateIndex
CREATE INDEX "supply_enforcement_holds_placed_at_id_idx" ON "supply_enforcement_holds"("placed_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_expenses_idempotency_key_key" ON "supply_expenses"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "supply_expenses_reversal_of_id_key" ON "supply_expenses"("reversal_of_id");

-- CreateIndex
CREATE INDEX "supply_expenses_account_id_created_at_id_idx" ON "supply_expenses"("account_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "supply_expenses_created_at_id_idx" ON "supply_expenses"("created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "supply_expenses_term_id_idx" ON "supply_expenses"("term_id");

-- CreateIndex
CREATE INDEX "supply_expenses_agreement_id_idx" ON "supply_expenses"("agreement_id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_cost_rates_sequence_key" ON "supply_cost_rates"("sequence");

-- CreateIndex
CREATE INDEX "supply_cost_rates_account_id_valid_from_sequence_idx" ON "supply_cost_rates"("account_id", "valid_from" DESC, "sequence" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "supply_cost_rates_version_id_model_id_key" ON "supply_cost_rates"("version_id", "model_id");

-- CreateIndex
CREATE INDEX "supply_revenue_allocations_account_id_period_start_idx" ON "supply_revenue_allocations"("account_id", "period_start");

-- CreateIndex
CREATE UNIQUE INDEX "suppliers_name_key" ON "suppliers"("name");

-- CreateIndex
CREATE INDEX "suppliers_created_at_id_idx" ON "suppliers"("created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_agreements_current_approval_id_key" ON "supplier_agreements"("current_approval_id");

-- CreateIndex
CREATE INDEX "supplier_agreements_supplier_id_idx" ON "supplier_agreements"("supplier_id");

-- CreateIndex
CREATE INDEX "supplier_agreements_created_at_id_idx" ON "supplier_agreements"("created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_agreements_id_supplier_id_key" ON "supplier_agreements"("id", "supplier_id");

-- CreateIndex
CREATE INDEX "supplier_agreement_approvals_agreement_id_approved_at_idx" ON "supplier_agreement_approvals"("agreement_id", "approved_at");

-- CreateIndex
CREATE INDEX "supply_plans_created_at_id_idx" ON "supply_plans"("created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_plans_supplier_id_name_key" ON "supply_plans"("supplier_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "supply_plans_id_supplier_id_key" ON "supply_plans"("id", "supplier_id");

-- CreateIndex
CREATE INDEX "supply_accounts_supplier_id_idx" ON "supply_accounts"("supplier_id");

-- CreateIndex
CREATE INDEX "supply_accounts_agreement_id_idx" ON "supply_accounts"("agreement_id");

-- CreateIndex
CREATE INDEX "supply_accounts_provider_id_idx" ON "supply_accounts"("provider_id");

-- CreateIndex
CREATE INDEX "supply_accounts_plan_id_idx" ON "supply_accounts"("plan_id");

-- CreateIndex
CREATE INDEX "supply_accounts_credential_id_idx" ON "supply_accounts"("credential_id");

-- CreateIndex
CREATE INDEX "supply_accounts_quota_group_id_idx" ON "supply_accounts"("quota_group_id");

-- CreateIndex
CREATE INDEX "supply_accounts_dedicated_workspace_id_idx" ON "supply_accounts"("dedicated_workspace_id");

-- CreateIndex
CREATE INDEX "supply_accounts_state_idx" ON "supply_accounts"("state");

-- CreateIndex
CREATE INDEX "supply_accounts_created_at_id_idx" ON "supply_accounts"("created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_accounts_agreement_id_supplier_account_reference_key" ON "supply_accounts"("agreement_id", "supplier_account_reference");

-- CreateIndex
CREATE INDEX "supply_terms_account_id_starts_at_idx" ON "supply_terms"("account_id", "starts_at");

-- CreateIndex
CREATE INDEX "supply_terms_ends_at_idx" ON "supply_terms"("ends_at");

-- CreateIndex
CREATE UNIQUE INDEX "supply_terms_account_id_sequence_key" ON "supply_terms"("account_id", "sequence");

-- CreateIndex
CREATE INDEX "supply_credentials_agreement_id_idx" ON "supply_credentials"("agreement_id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_pools_name_key" ON "supply_pools"("name");

-- CreateIndex
CREATE INDEX "supply_pools_created_at_id_idx" ON "supply_pools"("created_at", "id");

-- CreateIndex
CREATE INDEX "supply_pool_members_account_id_idx" ON "supply_pool_members"("account_id");

-- CreateIndex
CREATE INDEX "supply_quota_groups_parent_group_id_idx" ON "supply_quota_groups"("parent_group_id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_quota_groups_agreement_id_name_key" ON "supply_quota_groups"("agreement_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "supply_quota_groups_id_agreement_id_key" ON "supply_quota_groups"("id", "agreement_id");

-- CreateIndex
CREATE INDEX "supply_account_events_account_id_occurred_at_id_idx" ON "supply_account_events"("account_id", "occurred_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "supply_incidents_open_key_key" ON "supply_incidents"("open_key");

-- CreateIndex
CREATE INDEX "supply_incidents_status_opened_at_idx" ON "supply_incidents"("status", "opened_at" DESC);

-- CreateIndex
CREATE INDEX "supply_incidents_account_id_opened_at_idx" ON "supply_incidents"("account_id", "opened_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "supply_routing_policies_active_key_key" ON "supply_routing_policies"("active_key");

-- CreateIndex
CREATE UNIQUE INDEX "supply_routing_policies_scope_scope_id_version_key" ON "supply_routing_policies"("scope", "scope_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "supply_routing_decisions_request_id_key" ON "supply_routing_decisions"("request_id");

-- CreateIndex
CREATE INDEX "supply_routing_decisions_created_at_id_idx" ON "supply_routing_decisions"("created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "supply_routing_decisions_model_id_created_at_idx" ON "supply_routing_decisions"("model_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "supply_routing_decisions_workspace_id_created_at_idx" ON "supply_routing_decisions"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "supply_routing_decisions_chosen_account_id_created_at_idx" ON "supply_routing_decisions"("chosen_account_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "supply_routing_decisions_outcome_created_at_idx" ON "supply_routing_decisions"("outcome", "created_at" DESC);

-- CreateIndex
CREATE INDEX "gateway_attempts_supply_account_id_started_at_idx" ON "gateway_attempts"("supply_account_id", "started_at");

-- CreateIndex
CREATE INDEX "gateway_providers_supplier_id_idx" ON "gateway_providers"("supplier_id");

-- CreateIndex
CREATE INDEX "usage_attempts_supply_account_id_idx" ON "usage_attempts"("supply_account_id");

-- AddForeignKey
ALTER TABLE "second_factors" ADD CONSTRAINT "second_factors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_quota_windows" ADD CONSTRAINT "supply_quota_windows_definition_id_fkey" FOREIGN KEY ("definition_id") REFERENCES "supply_quota_definitions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_quota_buckets" ADD CONSTRAINT "supply_quota_buckets_window_id_fkey" FOREIGN KEY ("window_id") REFERENCES "supply_quota_windows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_capacity_reservation_holds" ADD CONSTRAINT "supply_capacity_reservation_holds_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "supply_capacity_reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_usage_events" ADD CONSTRAINT "supply_usage_events_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "supply_capacity_reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_expenses" ADD CONSTRAINT "supply_expenses_reversal_of_id_fkey" FOREIGN KEY ("reversal_of_id") REFERENCES "supply_expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_agreements" ADD CONSTRAINT "supplier_agreements_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_agreements" ADD CONSTRAINT "supplier_agreements_current_approval_id_fkey" FOREIGN KEY ("current_approval_id") REFERENCES "supplier_agreement_approvals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_agreement_approvals" ADD CONSTRAINT "supplier_agreement_approvals_agreement_id_fkey" FOREIGN KEY ("agreement_id") REFERENCES "supplier_agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_plans" ADD CONSTRAINT "supply_plans_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_accounts" ADD CONSTRAINT "supply_accounts_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_accounts" ADD CONSTRAINT "supply_accounts_agreement_id_supplier_id_fkey" FOREIGN KEY ("agreement_id", "supplier_id") REFERENCES "supplier_agreements"("id", "supplier_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "supply_accounts" ADD CONSTRAINT "supply_accounts_plan_id_supplier_id_fkey" FOREIGN KEY ("plan_id", "supplier_id") REFERENCES "supply_plans"("id", "supplier_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "supply_accounts" ADD CONSTRAINT "supply_accounts_quota_group_id_agreement_id_fkey" FOREIGN KEY ("quota_group_id", "agreement_id") REFERENCES "supply_quota_groups"("id", "agreement_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "supply_accounts" ADD CONSTRAINT "supply_accounts_credential_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "supply_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_terms" ADD CONSTRAINT "supply_terms_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "supply_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_credentials" ADD CONSTRAINT "supply_credentials_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_pool_members" ADD CONSTRAINT "supply_pool_members_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "supply_pools"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_pool_members" ADD CONSTRAINT "supply_pool_members_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "supply_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_quota_groups" ADD CONSTRAINT "supply_quota_groups_agreement_id_fkey" FOREIGN KEY ("agreement_id") REFERENCES "supplier_agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_quota_groups" ADD CONSTRAINT "supply_quota_groups_parent_group_id_agreement_id_fkey" FOREIGN KEY ("parent_group_id", "agreement_id") REFERENCES "supply_quota_groups"("id", "agreement_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "supply_account_events" ADD CONSTRAINT "supply_account_events_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "supply_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supply_expiry_notices" ADD CONSTRAINT "supply_expiry_notices_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "supply_terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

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
CREATE OR REPLACE TRIGGER supplier_agreements_no_delete
  BEFORE DELETE ON supplier_agreements
  FOR EACH ROW EXECUTE FUNCTION supply_inventory_reject_mutation();

-- ======== apps/api/src/domains/supply/sql/20-capacity.sql (verbatim)
-- Capacity constraints Prisma cannot express. Idempotent. Owner: VEGA.

ALTER TABLE supply_quota_definitions DROP CONSTRAINT IF EXISTS supply_quota_definitions_valid;
ALTER TABLE supply_quota_definitions ADD CONSTRAINT supply_quota_definitions_valid CHECK (
  allowance >= 0
  AND model_ids IS NOT NULL -- list columns are nullable; NULL would match no model
  AND safety_margin_bps BETWEEN 0 AND 10000
  AND (stale_after_seconds IS NULL OR stale_after_seconds > 0)
  AND (NOT sync_expected OR stale_after_seconds IS NOT NULL)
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
  CHECK (amount >= 0 AND (consumed IS NULL OR consumed >= 0));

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
      NEW.coefficients, NEW.model_multipliers)
     IS DISTINCT FROM
     (OLD.scope, OLD.scope_id, OLD.unit, OLD.model_ids, OLD.window_kind, OLD.window_seconds,
      OLD.bucket_seconds, OLD.anchor_at, OLD.calendar_unit, OLD.time_zone, OLD.anchor_day,
      OLD.coefficients, OLD.model_multipliers) THEN
    RAISE EXCEPTION 'a quota definition keeps its scope, unit, models and window' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS supply_quota_definitions_guard ON supply_quota_definitions;
CREATE TRIGGER supply_quota_definitions_guard BEFORE UPDATE ON supply_quota_definitions
  FOR EACH ROW EXECUTE FUNCTION supply_quota_definition_guard();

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
    'supply_expenses', 'supply_cost_rates', 'supply_revenue_allocations'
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
