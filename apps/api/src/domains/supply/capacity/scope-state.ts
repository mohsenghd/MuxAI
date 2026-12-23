// In-flight counters and exhaustion of accounts, quota groups and agreements as a whole.
import type { QuotaScope } from '@muxai/contracts';
import type { SupplyCapacityScopeState } from '@muxai/database';
import type { PoolLoad } from './admission.ts';
import type { Tx } from './database.ts';
import type { AccountScopes } from './quota-state.ts';

export interface ScopeKey {
  scope: QuotaScope;
  scopeId: string;
}

/** Account first, then the groups nearest first, then the agreement. */
export function scopeKeys({ accountId, quotaGroupIds, agreementId }: AccountScopes): ScopeKey[] {
  return [
    { scope: 'ACCOUNT', scopeId: accountId },
    ...quotaGroupIds.map((scopeId): ScopeKey => ({ scope: 'QUOTA_GROUP', scopeId })),
    { scope: 'AGREEMENT', scopeId: agreementId },
  ];
}

export const inScopes = (scopes: AccountScopes) => ({ OR: scopeKeys(scopes) });

export function readScopeStates(
  tx: Tx,
  scopes: AccountScopes,
): Promise<SupplyCapacityScopeState[]> {
  return tx.supplyCapacityScopeState.findMany({ where: inScopes(scopes) });
}

/**
 * Locks the counters of the account and its groups, always in the same order, creating missing
 * ones. The agreement has no concurrency limit, so its row is not locked by every request.
 */
export function lockCounters(tx: Tx, scopes: AccountScopes): Promise<void> {
  return lockCountersOf(tx, [scopes]);
}

/**
 * The same for several accounts at once. Taken account by account, a group they share would be held
 * while waiting for the next account, against a request that has the account and waits for the group.
 */
export async function lockCountersOf(tx: Tx, all: AccountScopes[]): Promise<void> {
  const accountIds = all.map(({ accountId }) => accountId);
  const quotaGroupIds = [...new Set(all.flatMap((scopes) => scopes.quotaGroupIds))];
  await tx.$executeRaw`
    INSERT INTO supply_capacity_scope_states (scope, scope_id)
    SELECT DISTINCT 'ACCOUNT'::supply_quota_scope, id
      FROM unnest(${accountIds}::text[]) AS t(id) ORDER BY id
    ON CONFLICT DO NOTHING`;
  await createGroupCounters(tx, quotaGroupIds);
  await tx.$queryRaw`
    SELECT scope_id FROM supply_capacity_scope_states
     WHERE (scope = 'ACCOUNT' AND scope_id = ANY(${accountIds}))
        OR (scope = 'QUOTA_GROUP' AND scope_id = ANY(${quotaGroupIds}))
     ORDER BY scope, scope_id
       FOR UPDATE`;
}

/** The rows of groups alone, for a decision about a group that comes from no account. */
export async function lockGroups(tx: Tx, quotaGroupIds: string[]): Promise<void> {
  await createGroupCounters(tx, quotaGroupIds);
  await tx.$queryRaw`
    SELECT scope_id FROM supply_capacity_scope_states
     WHERE scope = 'QUOTA_GROUP' AND scope_id = ANY(${quotaGroupIds})
     ORDER BY scope_id
       FOR UPDATE`;
}

async function createGroupCounters(tx: Tx, quotaGroupIds: string[]): Promise<void> {
  if (quotaGroupIds.length === 0) return;
  await tx.$executeRaw`
    INSERT INTO supply_capacity_scope_states (scope, scope_id)
    SELECT 'QUOTA_GROUP'::supply_quota_scope, id FROM unnest(${quotaGroupIds}::text[]) AS t(id) ORDER BY id
    ON CONFLICT DO NOTHING`;
}

/**
 * Requests in flight through a pool. Nobody else can add one until this transaction ends, provided
 * the limit exists for both; requests taken before it was set are counted as well.
 */
export async function poolLoad(
  tx: Tx,
  poolId: string | null,
  limits: Record<string, number | null>,
  lock: boolean,
): Promise<PoolLoad | null> {
  const limit = poolId === null ? null : (limits[poolId] ?? null);
  if (poolId === null || limit === null) return null;
  if (lock) {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`supply.pool:${poolId}`}, 0))`;
  }
  const inFlight = await tx.supplyCapacityReservation.count({ where: { poolId, state: 'HELD' } });
  return { poolId, limit, inFlight };
}

/** The counters must be locked. */
export async function countInFlight(tx: Tx, scopes: AccountScopes, change: 1 | -1): Promise<void> {
  await tx.supplyCapacityScopeState.updateMany({
    where: { OR: scopeKeys(scopes).filter(({ scope }) => scope !== 'AGREEMENT') },
    data: { inFlight: { increment: change } },
  });
}

/** Remembers a supplier-reported exhaustion for which there is no quota definition to mark. */
export async function exhaustScope(
  tx: Tx,
  { scope, scopeId }: ScopeKey,
  until: Date,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO supply_capacity_scope_states (scope, scope_id, exhausted_until)
    VALUES (${scope}::supply_quota_scope, ${scopeId}, ${until})
    ON CONFLICT (scope, scope_id) DO UPDATE
      SET exhausted_until = GREATEST(supply_capacity_scope_states.exhausted_until, EXCLUDED.exhausted_until)`;
}
