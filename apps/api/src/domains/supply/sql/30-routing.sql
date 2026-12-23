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
