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
