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
