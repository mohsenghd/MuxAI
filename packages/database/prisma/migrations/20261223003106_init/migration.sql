-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "LedgerAccountKind" AS ENUM ('WALLET_AVAILABLE', 'WALLET_RESERVED', 'EXTERNAL_PAYMENTS', 'PROMO_FUNDING', 'REVENUE_USAGE', 'SUBSCRIPTION_DEFERRED', 'REVENUE_SUBSCRIPTION', 'BREAKAGE', 'ADJUSTMENTS', 'WRITE_OFF');

-- CreateEnum
CREATE TYPE "LedgerTransactionKind" AS ENUM ('PAYMENT', 'GRANT', 'RESERVE', 'SETTLE', 'RELEASE', 'TRANSFER', 'EXPIRY', 'REFUND', 'REVERSAL', 'ADJUSTMENT', 'SUBSCRIPTION_PAYMENT', 'REVENUE_RECOGNITION');

-- CreateEnum
CREATE TYPE "BillingCurrency" AS ENUM ('USD', 'TOMAN', 'IRR');

-- CreateEnum
CREATE TYPE "BillingFunding" AS ENUM ('WALLET', 'SUBSCRIPTION');

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('HELD', 'SETTLED', 'RELEASED', 'RECONCILE');

-- CreateEnum
CREATE TYPE "UsageOutcome" AS ENUM ('COMPLETED', 'PARTIAL', 'FAILED');

-- CreateEnum
CREATE TYPE "UsageSource" AS ENUM ('PROVIDER', 'ESTIMATED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ReconciliationStatus" AS ENUM ('NONE', 'PENDING', 'RESOLVED');

-- CreateEnum
CREATE TYPE "PriceScope" AS ENUM ('PUBLIC', 'RESELLER', 'WORKSPACE');

-- CreateEnum
CREATE TYPE "CreditLotKind" AS ENUM ('TRIAL', 'PROMO', 'PAID');

-- CreateEnum
CREATE TYPE "PaymentPurpose" AS ENUM ('TOPUP', 'SUBSCRIPTION');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('REQUESTED', 'SUBMITTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "Locale" AS ENUM ('fa', 'en');

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "WorkspaceType" AS ENUM ('ORGANIZATION', 'PERSONAL');

-- CreateEnum
CREATE TYPE "WorkspaceStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "MembershipRole" AS ENUM ('ADMIN', 'MEMBER');

-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "ApiKeyStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('USER', 'API_KEY', 'SYSTEM');

-- CreateEnum
CREATE TYPE "DevMailKind" AS ENUM ('INVITATION', 'PASSWORD_RESET');

-- CreateEnum
CREATE TYPE "AccessRequestStatus" AS ENUM ('NEW', 'HANDLED');

-- CreateEnum
CREATE TYPE "gateway_health_status" AS ENUM ('UNKNOWN', 'HEALTHY', 'UNHEALTHY');

-- CreateEnum
CREATE TYPE "gateway_model_kind" AS ENUM ('CHAT', 'EMBEDDING', 'IMAGE', 'AUDIO', 'VIDEO');

-- CreateEnum
CREATE TYPE "gateway_request_status" AS ENUM ('PENDING', 'COMPLETED', 'PARTIAL', 'FAILED', 'REJECTED');

-- CreateEnum
CREATE TYPE "gateway_settlement_state" AS ENUM ('NONE', 'HELD', 'SETTLED', 'RELEASED');

-- CreateEnum
CREATE TYPE "gateway_attempt_result" AS ENUM ('success', 'error', 'timeout', 'rate_limited', 'aborted');

-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" TEXT NOT NULL,
    "kind" "LedgerAccountKind" NOT NULL,
    "workspace_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_transactions" (
    "id" TEXT NOT NULL,
    "type" "LedgerTransactionKind" NOT NULL,
    "workspace_id" TEXT,
    "counterparty_workspace_id" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "external_reference" TEXT,
    "related_request_id" TEXT,
    "related_transaction_id" TEXT,
    "original_amount" BIGINT,
    "original_currency" "BillingCurrency",
    "toman_per_usd" BIGINT,
    "actor_user_id" TEXT,
    "actor_api_key_id" TEXT,
    "note" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ledger_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_legs" (
    "id" TEXT NOT NULL,
    "transaction_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "from_account_id" TEXT NOT NULL,
    "to_account_id" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,

    CONSTRAINT "ledger_legs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallet_balances" (
    "workspace_id" TEXT NOT NULL,
    "available" BIGINT NOT NULL DEFAULT 0,
    "reserved" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_balances_pkey" PRIMARY KEY ("workspace_id")
);

-- CreateTable
CREATE TABLE "credit_lots" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "kind" "CreditLotKind" NOT NULL,
    "original_amount" BIGINT NOT NULL,
    "remaining" BIGINT NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "source_transaction_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "credit_lots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reservations" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT,
    "api_key_id" TEXT,
    "model_id" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "funding" "BillingFunding" NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'HELD',
    "amount" BIGINT NOT NULL,
    "price_version_id" TEXT NOT NULL,
    "target_margin_bps" INTEGER NOT NULL,
    "estimate" JSONB NOT NULL,
    "charged" BIGINT,
    "released" BIGINT,
    "status_reason" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_records" (
    "id" TEXT NOT NULL,
    "reservation_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT,
    "api_key_id" TEXT,
    "model_id" TEXT NOT NULL,
    "funding" "BillingFunding" NOT NULL,
    "surface" TEXT NOT NULL,
    "outcome" "UsageOutcome" NOT NULL,
    "usage_source" "UsageSource" NOT NULL,
    "input_tokens" BIGINT NOT NULL,
    "cached_input_tokens" BIGINT NOT NULL,
    "cache_write_tokens" BIGINT NOT NULL,
    "output_tokens" BIGINT NOT NULL,
    "reasoning_tokens" BIGINT NOT NULL,
    "images" BIGINT NOT NULL,
    "audio_ms" BIGINT NOT NULL,
    "video_ms" BIGINT NOT NULL,
    "requests" BIGINT NOT NULL,
    "price_version_id" TEXT NOT NULL,
    "computed_charge" BIGINT NOT NULL,
    "charged" BIGINT NOT NULL,
    "written_off" BIGINT NOT NULL DEFAULT 0,
    "charged_paid" BIGINT NOT NULL DEFAULT 0,
    "charged_promo" BIGINT NOT NULL DEFAULT 0,
    "supplier_cost" BIGINT,
    "known_supplier_cost" BIGINT NOT NULL,
    "gross_profit" BIGINT,
    "gross_margin_bps" INTEGER,
    "reconciliation" "ReconciliationStatus" NOT NULL DEFAULT 'NONE',
    "reconciliation_reasons" TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_attempts" (
    "id" TEXT NOT NULL,
    "usage_record_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "route_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "upstream_model" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "reached_provider" BOOLEAN NOT NULL,
    "cost_version_id" TEXT,
    "landed_unit_costs" JSONB,
    "usage" JSONB,
    "supplier_cost" BIGINT,

    CONSTRAINT "usage_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_versions" (
    "id" TEXT NOT NULL,
    "scope" "PriceScope" NOT NULL,
    "scope_workspace_id" TEXT,
    "sequence" BIGSERIAL NOT NULL,
    "effective_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "created_by_user_id" TEXT,
    "note" TEXT,

    CONSTRAINT "price_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_entries" (
    "id" TEXT NOT NULL,
    "price_version_id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "input" BIGINT NOT NULL,
    "cached_input" BIGINT NOT NULL,
    "cache_write" BIGINT NOT NULL,
    "output" BIGINT NOT NULL,
    "per_image" BIGINT,
    "per_audio_second" BIGINT,
    "per_video_second" BIGINT,
    "per_request" BIGINT,
    "target_margin_bps" INTEGER,

    CONSTRAINT "price_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "toman_per_usd" BIGINT NOT NULL DEFAULT 300000,
    "tax_bps" INTEGER NOT NULL DEFAULT 0,
    "default_target_margin_bps" INTEGER NOT NULL DEFAULT 4000,
    "reservation_ttl_seconds" INTEGER NOT NULL DEFAULT 900,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by_user_id" TEXT,

    CONSTRAINT "billing_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "invoice_sequence" SERIAL NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'manual_bank_transfer',
    "purpose" "PaymentPurpose" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'REQUESTED',
    "amount_toman" BIGINT NOT NULL,
    "tax_bps" INTEGER NOT NULL,
    "tax_toman" BIGINT NOT NULL,
    "total_toman" BIGINT NOT NULL,
    "toman_per_usd" BIGINT NOT NULL,
    "credit_amount" BIGINT NOT NULL,
    "bank_reference" TEXT,
    "proof_object_id" TEXT,
    "rejection_reason" TEXT,
    "subscription_id" TEXT,
    "requested_by_user_id" TEXT,
    "decided_by_user_id" TEXT,
    "ledger_transaction_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "submitted_at" TIMESTAMPTZ(3),
    "decided_at" TIMESTAMPTZ(3),

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "locale" "Locale" NOT NULL DEFAULT 'fa',
    "is_platform_operator" BOOLEAN NOT NULL DEFAULT false,
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "active_workspace_id" TEXT,
    "csrf_secret" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "idle_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "absolute_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_reason" TEXT,
    "user_agent" TEXT,
    "ip" TEXT,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "WorkspaceType" NOT NULL DEFAULT 'ORGANIZATION',
    "status" "WorkspaceStatus" NOT NULL DEFAULT 'ACTIVE',
    "is_reseller" BOOLEAN NOT NULL DEFAULT false,
    "reseller_workspace_id" TEXT,
    "models_restricted" BOOLEAN NOT NULL DEFAULT false,
    "allowed_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "role" "MembershipRole" NOT NULL DEFAULT 'MEMBER',
    "status" "MembershipStatus" NOT NULL DEFAULT 'ACTIVE',
    "models_restricted" BOOLEAN NOT NULL DEFAULT false,
    "allowed_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitations" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "MembershipRole" NOT NULL DEFAULT 'MEMBER',
    "token_hash" TEXT NOT NULL,
    "invited_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_at" TIMESTAMPTZ(3),
    "accepted_by_user_id" TEXT,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "password_reset_tokens" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "verifier" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "display_prefix" TEXT NOT NULL,
    "status" "ApiKeyStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_by_user_id" TEXT,
    "owner_user_id" TEXT,
    "models_restricted" BOOLEAN NOT NULL DEFAULT false,
    "allowed_models" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "spending_limit_nano" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "rotated_at" TIMESTAMPTZ(3),

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workspace_id" TEXT,
    "actor_type" "AuditActorType" NOT NULL,
    "actor_id" TEXT,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "request_id" TEXT,
    "ip" TEXT,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "dedupe_key" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dev_mailbox" (
    "id" TEXT NOT NULL,
    "kind" "DevMailKind" NOT NULL,
    "recipient" TEXT NOT NULL,
    "link" TEXT NOT NULL,
    "workspace_id" TEXT,
    "triggered_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dev_mailbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_requests" (
    "id" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" "AccessRequestStatus" NOT NULL DEFAULT 'NEW',
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "handled_at" TIMESTAMPTZ(3),
    "handled_by_user_id" TEXT,

    CONSTRAINT "access_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_providers" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "base_url" TEXT NOT NULL,
    "encrypted_credentials" BYTEA,
    "options" JSONB NOT NULL DEFAULT '{}',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "health_status" "gateway_health_status" NOT NULL DEFAULT 'UNKNOWN',
    "health_checked_at" TIMESTAMPTZ(3),
    "health_latency_ms" INTEGER,
    "health_detail" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gateway_providers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_models" (
    "id" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "kind" "gateway_model_kind" NOT NULL DEFAULT 'CHAT',
    "capabilities" JSONB NOT NULL,
    "context_window" INTEGER,
    "max_output_tokens" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ai_models_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_routes" (
    "id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "upstream_model" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "capability_overrides" JSONB NOT NULL DEFAULT '{}',
    "options" JSONB NOT NULL DEFAULT '{}',
    "max_concurrency" INTEGER,
    "first_content_timeout_ms" INTEGER NOT NULL DEFAULT 60000,
    "idle_timeout_ms" INTEGER NOT NULL DEFAULT 60000,
    "total_timeout_ms" INTEGER NOT NULL DEFAULT 600000,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "provider_routes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "route_cost_versions" (
    "id" TEXT NOT NULL,
    "route_id" TEXT NOT NULL,
    "input" BIGINT NOT NULL,
    "cached_input" BIGINT NOT NULL,
    "cache_write" BIGINT NOT NULL,
    "output" BIGINT NOT NULL,
    "per_image" BIGINT,
    "per_audio_second" BIGINT,
    "per_video_second" BIGINT,
    "per_request" BIGINT,
    "effective_from" TIMESTAMPTZ(3) NOT NULL,
    "source" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "route_cost_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_requests" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "principal_kind" TEXT NOT NULL,
    "user_id" TEXT,
    "api_key_id" TEXT,
    "model_id" TEXT NOT NULL,
    "dialect" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "funding" TEXT NOT NULL,
    "stream" BOOLEAN NOT NULL,
    "status" "gateway_request_status" NOT NULL DEFAULT 'PENDING',
    "settlement" "gateway_settlement_state" NOT NULL DEFAULT 'NONE',
    "reservation_id" TEXT,
    "error_code" TEXT,
    "finish_reason" TEXT,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "cached_input_tokens" INTEGER NOT NULL DEFAULT 0,
    "cache_write_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "reasoning_tokens" INTEGER NOT NULL DEFAULT 0,
    "usage_source" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "dispatched_at" TIMESTAMPTZ(3),
    "first_content_ms" INTEGER,
    "completed_at" TIMESTAMPTZ(3),
    "total_ms" INTEGER,

    CONSTRAINT "gateway_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_attempts" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "route_id" TEXT NOT NULL,
    "provider_id" TEXT NOT NULL,
    "upstream_model" TEXT NOT NULL,
    "cost_version_id" TEXT,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "first_byte_ms" INTEGER,
    "total_ms" INTEGER NOT NULL,
    "result" "gateway_attempt_result" NOT NULL,
    "reached_provider" BOOLEAN NOT NULL,
    "usage" JSONB,

    CONSTRAINT "gateway_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_accounts_workspace_id_kind_key" ON "ledger_accounts"("workspace_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_transactions_idempotency_key_key" ON "ledger_transactions"("idempotency_key");

-- CreateIndex
CREATE INDEX "ledger_transactions_workspace_id_created_at_id_idx" ON "ledger_transactions"("workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "ledger_transactions_counterparty_workspace_id_created_at_id_idx" ON "ledger_transactions"("counterparty_workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "ledger_transactions_related_request_id_idx" ON "ledger_transactions"("related_request_id");

-- CreateIndex
CREATE INDEX "ledger_transactions_related_transaction_id_idx" ON "ledger_transactions"("related_transaction_id");

-- CreateIndex
CREATE INDEX "ledger_legs_from_account_id_idx" ON "ledger_legs"("from_account_id");

-- CreateIndex
CREATE INDEX "ledger_legs_to_account_id_idx" ON "ledger_legs"("to_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_legs_transaction_id_position_key" ON "ledger_legs"("transaction_id", "position");

-- CreateIndex
CREATE INDEX "credit_lots_workspace_id_expires_at_idx" ON "credit_lots"("workspace_id", "expires_at");

-- CreateIndex
CREATE INDEX "credit_lots_source_transaction_id_idx" ON "credit_lots"("source_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "reservations_request_id_key" ON "reservations"("request_id");

-- CreateIndex
CREATE INDEX "reservations_workspace_id_status_idx" ON "reservations"("workspace_id", "status");

-- CreateIndex
CREATE INDEX "reservations_status_expires_at_idx" ON "reservations"("status", "expires_at");

-- CreateIndex
CREATE INDEX "reservations_api_key_id_status_idx" ON "reservations"("api_key_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "usage_records_reservation_id_key" ON "usage_records"("reservation_id");

-- CreateIndex
CREATE UNIQUE INDEX "usage_records_request_id_key" ON "usage_records"("request_id");

-- CreateIndex
CREATE INDEX "usage_records_workspace_id_created_at_id_idx" ON "usage_records"("workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "usage_records_workspace_id_user_id_created_at_idx" ON "usage_records"("workspace_id", "user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "usage_records_api_key_id_created_at_idx" ON "usage_records"("api_key_id", "created_at");

-- CreateIndex
CREATE INDEX "usage_records_model_id_created_at_idx" ON "usage_records"("model_id", "created_at");

-- CreateIndex
CREATE INDEX "usage_records_reconciliation_created_at_idx" ON "usage_records"("reconciliation", "created_at");

-- CreateIndex
CREATE INDEX "usage_attempts_route_id_idx" ON "usage_attempts"("route_id");

-- CreateIndex
CREATE INDEX "usage_attempts_provider_id_idx" ON "usage_attempts"("provider_id");

-- CreateIndex
CREATE UNIQUE INDEX "usage_attempts_usage_record_id_position_key" ON "usage_attempts"("usage_record_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "price_versions_sequence_key" ON "price_versions"("sequence");

-- CreateIndex
CREATE INDEX "price_versions_scope_scope_workspace_id_effective_at_idx" ON "price_versions"("scope", "scope_workspace_id", "effective_at");

-- CreateIndex
CREATE INDEX "price_entries_model_id_idx" ON "price_entries"("model_id");

-- CreateIndex
CREATE UNIQUE INDEX "price_entries_price_version_id_model_id_key" ON "price_entries"("price_version_id", "model_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_invoice_sequence_key" ON "payments"("invoice_sequence");

-- CreateIndex
CREATE UNIQUE INDEX "payments_ledger_transaction_id_key" ON "payments"("ledger_transaction_id");

-- CreateIndex
CREATE INDEX "payments_workspace_id_created_at_id_idx" ON "payments"("workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "payments_status_created_at_id_idx" ON "payments"("status", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "payments_bank_reference_idx" ON "payments"("bank_reference");

-- CreateIndex
CREATE UNIQUE INDEX "payments_workspace_id_bank_reference_key" ON "payments"("workspace_id", "bank_reference");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_revoked_at_idx" ON "sessions"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "sessions_absolute_expires_at_idx" ON "sessions"("absolute_expires_at");

-- CreateIndex
CREATE INDEX "workspaces_reseller_workspace_id_idx" ON "workspaces"("reseller_workspace_id");

-- CreateIndex
CREATE INDEX "memberships_user_id_idx" ON "memberships"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_workspace_id_user_id_key" ON "memberships"("workspace_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "invitations"("token_hash");

-- CreateIndex
CREATE INDEX "invitations_workspace_id_created_at_idx" ON "invitations"("workspace_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key" ON "password_reset_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "password_reset_tokens_user_id_idx" ON "password_reset_tokens"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_id_key" ON "api_keys"("key_id");

-- CreateIndex
CREATE INDEX "api_keys_workspace_id_created_at_idx" ON "api_keys"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "api_keys_owner_user_id_idx" ON "api_keys"("owner_user_id");

-- CreateIndex
CREATE INDEX "audit_log_workspace_id_occurred_at_idx" ON "audit_log"("workspace_id", "occurred_at");

-- CreateIndex
CREATE INDEX "audit_log_actor_id_occurred_at_idx" ON "audit_log"("actor_id", "occurred_at");

-- CreateIndex
CREATE INDEX "audit_log_action_occurred_at_idx" ON "audit_log"("action", "occurred_at");

-- CreateIndex
CREATE INDEX "notifications_user_id_workspace_id_created_at_idx" ON "notifications"("user_id", "workspace_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_workspace_id_user_id_dedupe_key_key" ON "notifications"("workspace_id", "user_id", "dedupe_key");

-- CreateIndex
CREATE INDEX "dev_mailbox_created_at_idx" ON "dev_mailbox"("created_at");

-- CreateIndex
CREATE INDEX "dev_mailbox_workspace_id_triggered_by_user_id_created_at_idx" ON "dev_mailbox"("workspace_id", "triggered_by_user_id", "created_at");

-- CreateIndex
CREATE INDEX "access_requests_status_created_at_idx" ON "access_requests"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_providers_name_key" ON "gateway_providers"("name");

-- CreateIndex
CREATE INDEX "provider_routes_provider_id_idx" ON "provider_routes"("provider_id");

-- CreateIndex
CREATE UNIQUE INDEX "provider_routes_model_id_provider_id_upstream_model_key" ON "provider_routes"("model_id", "provider_id", "upstream_model");

-- CreateIndex
CREATE INDEX "route_cost_versions_route_id_effective_from_idx" ON "route_cost_versions"("route_id", "effective_from");

-- CreateIndex
CREATE INDEX "gateway_requests_workspace_id_created_at_idx" ON "gateway_requests"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "gateway_requests_status_created_at_idx" ON "gateway_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "gateway_requests_settlement_created_at_idx" ON "gateway_requests"("settlement", "created_at");

-- CreateIndex
CREATE INDEX "gateway_attempts_route_id_started_at_idx" ON "gateway_attempts"("route_id", "started_at");

-- CreateIndex
CREATE INDEX "gateway_attempts_provider_id_started_at_idx" ON "gateway_attempts"("provider_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_attempts_request_id_sequence_key" ON "gateway_attempts"("request_id", "sequence");

-- AddForeignKey
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_related_transaction_id_fkey" FOREIGN KEY ("related_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_legs" ADD CONSTRAINT "ledger_legs_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_legs" ADD CONSTRAINT "ledger_legs_from_account_id_fkey" FOREIGN KEY ("from_account_id") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_legs" ADD CONSTRAINT "ledger_legs_to_account_id_fkey" FOREIGN KEY ("to_account_id") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_lots" ADD CONSTRAINT "credit_lots_source_transaction_id_fkey" FOREIGN KEY ("source_transaction_id") REFERENCES "ledger_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_price_version_id_fkey" FOREIGN KEY ("price_version_id") REFERENCES "price_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_price_version_id_fkey" FOREIGN KEY ("price_version_id") REFERENCES "price_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_attempts" ADD CONSTRAINT "usage_attempts_usage_record_id_fkey" FOREIGN KEY ("usage_record_id") REFERENCES "usage_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_entries" ADD CONSTRAINT "price_entries_price_version_id_fkey" FOREIGN KEY ("price_version_id") REFERENCES "price_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_workspace_id_fkey" FOREIGN KEY ("active_workspace_id") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_reseller_workspace_id_fkey" FOREIGN KEY ("reseller_workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_routes" ADD CONSTRAINT "provider_routes_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "ai_models"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_routes" ADD CONSTRAINT "provider_routes_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "gateway_providers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "route_cost_versions" ADD CONSTRAINT "route_cost_versions_route_id_fkey" FOREIGN KEY ("route_id") REFERENCES "provider_routes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gateway_attempts" ADD CONSTRAINT "gateway_attempts_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "gateway_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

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
    'ledger_accounts', 'ledger_transactions', 'ledger_legs', 'price_versions', 'price_entries'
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
      NEW.tax_toman, NEW.total_toman, NEW.toman_per_usd, NEW.credit_amount, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.invoice_sequence, OLD.workspace_id, OLD.purpose, OLD.amount_toman, OLD.tax_bps,
      OLD.tax_toman, OLD.total_toman, OLD.toman_per_usd, OLD.credit_amount, OLD.created_at) THEN
    RAISE EXCEPTION 'the financial snapshot of a payment is immutable'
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

ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_amounts_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_amounts_check
  CHECK (computed_charge >= 0 AND charged >= 0 AND written_off >= 0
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

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amounts_check;
ALTER TABLE payments ADD CONSTRAINT payments_amounts_check
  CHECK (amount_toman > 0 AND tax_bps >= 0 AND tax_toman >= 0
         AND total_toman = amount_toman + tax_toman AND toman_per_usd > 0 AND credit_amount > 0);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_state_check;
ALTER TABLE payments ADD CONSTRAINT payments_state_check
  CHECK ((status::text = 'REQUESTED' OR bank_reference IS NOT NULL)
         AND ((status::text IN ('APPROVED', 'REJECTED')) = (decided_at IS NOT NULL)));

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
