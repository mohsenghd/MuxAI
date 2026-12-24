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
