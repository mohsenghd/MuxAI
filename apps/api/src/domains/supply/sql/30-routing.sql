-- Supply routing constraints Prisma cannot express. Idempotent. Owner: NOVA.

ALTER TABLE supply_incidents DROP CONSTRAINT IF EXISTS supply_incidents_open_key;
ALTER TABLE supply_incidents ADD CONSTRAINT supply_incidents_open_key CHECK (
  (status = 'OPEN') = (open_key IS NOT NULL) AND (status = 'RESOLVED') = (resolved_at IS NOT NULL)
);

ALTER TABLE supply_routing_policies DROP CONSTRAINT IF EXISTS supply_routing_policies_active;
ALTER TABLE supply_routing_policies ADD CONSTRAINT supply_routing_policies_active CHECK (
  (status = 'ACTIVE' AND active_pool_id IS NOT NULL AND active_pool_id = pool_id AND activated_at IS NOT NULL)
  OR (status <> 'ACTIVE' AND active_pool_id IS NULL)
);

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
