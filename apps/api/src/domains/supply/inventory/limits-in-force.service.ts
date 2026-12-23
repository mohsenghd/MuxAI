// An edit never takes an account out from under a limit or a supplier's decision that applies now:
// the next request would be served as if it did not exist. The capacity engine says what applies.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  SUPPLY_CAPACITY_PORT,
  type InventoryRefusalCode,
  type QuotaScope,
  type ReasonCode,
  type ScopeLimitsInForce,
  type SupplyCapacityPort,
} from '@muxai/contracts';
import { lockCountersOf, scopeKeys } from '../capacity/scope-state.ts';
import { chainOf } from './quota-group-chain.ts';
import { refused, requirePort, type Tx } from './support.ts';

interface Scopes {
  accountId: string;
  agreementId: string;
  quotaGroupIds: string[];
}
const key = ({ scope, scopeId }: { scope: QuotaScope; scopeId: string }) => `${scope}:${scopeId}`;

@Injectable()
export class LimitsInForceService {
  constructor(
    @Optional() @Inject(SUPPLY_CAPACITY_PORT) private readonly capacity?: SupplyCapacityPort,
  ) {}

  /**
   * Another group, or none, for one account. A move that keeps every group above the account (into
   * a group, or into a subgroup) only adds limits and is always possible.
   */
  async assertMayChangeGroup(
    tx: Tx,
    account: { id: string; agreementId: string; quotaGroupId: string | null },
    to: string | null,
  ): Promise<void> {
    const groups = await linksOf(tx, account.agreementId);
    const quotaGroupIds = chainOf(groups, account.quotaGroupId).map((group) => group.id);
    const kept = new Set(chainOf(groups, to).map((group) => group.id));
    await this.assertNothingApplies(
      tx,
      { accountId: account.id, agreementId: account.agreementId, quotaGroupIds },
      quotaGroupIds.filter((id) => !kept.has(id)),
    );
  }

  /** Another parent, or none: the same for every account in the group or below it. */
  async assertMayChangeParent(
    tx: Tx,
    group: { id: string; agreementId: string },
    to: string | null,
  ): Promise<void> {
    const groups = await linksOf(tx, group.agreementId);
    const above = chainOf(groups, group.id).map(({ id }) => id);
    const kept = new Set([group.id, ...chainOf(groups, to).map(({ id }) => id)]);
    const lost = above.filter((id) => !kept.has(id));
    if (lost.length === 0) return;
    const below = [...groups.keys()].filter((id) =>
      chainOf(groups, id).some((ancestor) => ancestor.id === group.id),
    );
    // One account stands for all: what matters here belongs to the groups they share.
    const member = await tx.supplyAccount.findFirst({
      where: { quotaGroupId: { in: below }, archivedAt: null },
      orderBy: { id: 'asc' },
    });
    if (!member) return;
    const quotaGroupIds = chainOf(groups, member.quotaGroupId).map(({ id }) => id);
    await this.assertNothingApplies(
      tx,
      { accountId: member.id, agreementId: group.agreementId, quotaGroupIds },
      lost,
    );
  }

  /**
   * Accounts whose key or reference another account is about to get. Refused while a hold is open
   * on any scope of theirs, or while a limit is used up or used that would not apply to
   * `accountId` (null: not created yet). Running requests end by themselves.
   */
  async assertNothingStands(
    tx: Tx,
    action: string,
    accountId: string | null,
    others: readonly string[],
  ): Promise<void> {
    if (others.length === 0) return;
    const own = new Set(
      accountId === null ? [] : scopeKeys(await scopesOf(tx, accountId)).map(key),
    );
    const standing: Scopes[] = [];
    for (const other of others) standing.push(await scopesOf(tx, other));
    // All at once: one after the other could deadlock with a request on a group they share.
    if (standing.length > 1) await lockCountersOf(tx, standing);
    for (const scopes of standing) {
      const lost = new Set(
        scopeKeys(scopes)
          .map(key)
          .filter((scope) => !own.has(scope)),
      );
      const found = await this.inForce(tx, scopes);
      if (found.some(({ holds }) => holds.length > 0)) refuse(action, held);
      assertUnused(
        action,
        found.filter((scope) => lost.has(key(scope))),
      );
    }
  }

  private async assertNothingApplies(tx: Tx, scopes: Scopes, lost: string[]): Promise<void> {
    if (lost.length === 0) return;
    const found = await this.inForce(tx, scopes);
    // An open enforcement hold on the account itself or on any scope above it blocks a group change
    // (no restructuring under enforcement review); the lost-scopes rule applies to limits,
    // exhaustion, usage and running requests only.
    if (found.some(({ holds }) => holds.length > 0)) refuse('edit', held);
    // What the account keeps goes with it. Its requests count in every group they run in.
    const left = found.filter(
      ({ scope, scopeId }) => scope === 'QUOTA_GROUP' && lost.includes(scopeId),
    );
    assertUnused('edit', left);
    if (left.some(({ inFlight }) => inFlight)) refuse('edit', { code: 'REQUESTS_IN_FLIGHT' });
  }

  /** No request can reserve on the account or its groups until `tx` has ended. */
  private inForce(tx: Tx, scopes: Scopes): Promise<ScopeLimitsInForce[]> {
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    return capacity.limitsInForce(scopes, { transaction: tx });
  }
}

/** `lost`: what stands on the scopes that would no longer apply. */
function assertUnused(action: string, lost: ScopeLimitsInForce[]): void {
  const until = lost.find(({ exhaustedUntil }) => exhaustedUntil !== null)?.exhaustedUntil;
  if (until) refuse(action, { code: 'LIMIT_EXHAUSTED', params: { until } });
  const [used] = lost.flatMap(({ usedWindows }) => usedWindows);
  if (used)
    refuse(action, {
      code: 'LIMIT_IN_USE',
      params: used.nextResetAt ? { until: used.nextResetAt } : {},
    });
}

async function scopesOf(tx: Tx, accountId: string): Promise<Scopes> {
  const account = await tx.supplyAccount.findUniqueOrThrow({ where: { id: accountId } });
  const groups = await linksOf(tx, account.agreementId);
  return {
    accountId,
    agreementId: account.agreementId,
    quotaGroupIds: chainOf(groups, account.quotaGroupId).map((group) => group.id),
  };
}

type Refusal = ReasonCode & { code: InventoryRefusalCode };
const held: Refusal = { code: 'ENFORCEMENT_HOLD' };
function refuse(action: string, reason: Refusal): never {
  throw refused(action, reason);
}

async function linksOf(db: Pick<Tx, 'supplyQuotaGroup'>, agreementId: string) {
  const groups = await db.supplyQuotaGroup.findMany({
    where: { agreementId },
    select: { id: true, parentGroupId: true },
  });
  return new Map(groups.map((group) => [group.id, group]));
}
