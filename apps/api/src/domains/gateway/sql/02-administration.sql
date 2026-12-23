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
