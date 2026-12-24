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

ALTER TABLE supply_overflow_corrections DROP CONSTRAINT IF EXISTS supply_overflow_corrections_valid;
ALTER TABLE supply_overflow_corrections ADD CONSTRAINT supply_overflow_corrections_valid
  CHECK (previous_cost >= 0 AND cost >= 0 AND cost <> previous_cost AND reason <> '');
DROP TRIGGER IF EXISTS supply_overflow_corrections_append_only ON supply_overflow_corrections;
CREATE TRIGGER supply_overflow_corrections_append_only BEFORE UPDATE OR DELETE ON supply_overflow_corrections
  FOR EACH ROW EXECUTE FUNCTION supply_capacity_reject_change();
