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

/**
 * Before the links between the groups of an agreement are read to decide about a change of an
 * account's group or a group's parent: two such changes, each allowed alone, could together take an
 * account out from under a limit. Inserts that refer to the agreement do not wait.
 *
 * Order of the locks of the inventory, for whoever takes several: account row, group links,
 * providers, identity, counters (all in one call), group row.
 */
export async function lockGroupLinks(tx: Tx, agreementId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM supplier_agreements WHERE id = ${agreementId} FOR NO KEY UPDATE`;
}

@Injectable()
export class LimitsInForceService {
  constructor(
    @Optional() @Inject(SUPPLY_CAPACITY_PORT) private readonly capacity?: SupplyCapacityPort,
  ) {}

  /**
   * Another group, or none, for one account. A move that keeps every group above the account (into
   * a group, or into a subgroup) only adds limits and is always possible. The caller holds
   * `lockGroupLinks`.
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

  /**
   * Another parent, or none: the same for every account in the group or below it. Archived ones
   * count: their key and reference can be taken over, and `assertNothingStands` finds what stood
   * against them by the groups they are in. An open hold anywhere in the group, below or above it
   * refuses every change, also one that would only add limits: no restructuring under enforcement
   * review. The caller holds `lockGroupLinks`.
   */
  async assertMayChangeParent(
    tx: Tx,
    group: { id: string; agreementId: string },
    to: string | null,
  ): Promise<void> {
    const groups = await linksOf(tx, group.agreementId);
    const above = chainOf(groups, group.id).map(({ id }) => id);
    const kept = new Set([group.id, ...chainOf(groups, to).map(({ id }) => id)]);
    if ((groups.get(group.id)?.parentGroupId ?? null) === to) return;
    const below = [...groups.keys()].filter((id) =>
      chainOf(groups, id).some((ancestor) => ancestor.id === group.id),
    );
    const members = await tx.supplyAccount.findMany({
      where: { quotaGroupId: { in: below } },
      select: { id: true, quotaGroupId: true },
      orderBy: { id: 'asc' },
    });
    const [member] = members;
    if (!member) return;
    // The limits that matter belong to the groups all of them share, so one account stands for all.
    const found = await this.inForce(tx, {
      accountId: member.id,
      agreementId: group.agreementId,
      quotaGroupIds: chainOf(groups, member.quotaGroupId).map(({ id }) => id),
    });
    // Holds do not. Whoever places one on a member waits for the counters locked above.
    const holds = await tx.supplyEnforcementHold.count({
      where: {
        liftedAt: null,
        OR: [
          { scope: 'ACCOUNT', scopeId: { in: members.map(({ id }) => id) } },
          { scope: 'QUOTA_GROUP', scopeId: { in: [...below, ...above] } },
          { scope: 'AGREEMENT', scopeId: group.agreementId },
        ],
      },
    });
    if (holds > 0) refuse('edit', held);
    assertLeavable(
      found,
      above.filter((id) => !kept.has(id)),
    );
  }

  /**
   * Accounts whose key or reference another account is about to get. Refused while a hold is open
   * on any scope of theirs, or while a limit is used up or used that would not apply to
   * `accountId` (null: not created yet). Running requests end by themselves.
   *
   * `regrouping`: the caller goes on to `assertMayChangeGroup` for `accountId`. A request has its
   * account and waits for the group, so nobody may have the group and then wait for the account.
   */
  async assertNothingStands(
    tx: Tx,
    action: string,
    accountId: string | null,
    others: readonly string[],
    { regrouping = false } = {},
  ): Promise<void> {
    if (others.length === 0) return;
    const standing: Scopes[] = [];
    for (const other of others) standing.push(await scopesOf(tx, other));
    // All at once: one after the other could deadlock with a request on a group they share.
    await lockCountersOf(
      tx,
      regrouping && accountId !== null ? [...standing, await scopesOf(tx, accountId)] : standing,
    );
    // Only now: a group of `accountId` leaves a limit under the counter of that limit, so from here
    // on the limits that `accountId` shares with the others stay above it.
    const own = new Set(
      accountId === null ? [] : scopeKeys(await scopesOf(tx, accountId)).map(key),
    );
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
    assertLeavable(found, lost);
  }

  /** No request can reserve on the account or its groups until `tx` has ended. */
  private inForce(tx: Tx, scopes: Scopes): Promise<ScopeLimitsInForce[]> {
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    return capacity.limitsInForce(scopes, { transaction: tx });
  }
}

/** What an account keeps goes with it. Its requests count in every group they run in. */
function assertLeavable(found: ScopeLimitsInForce[], lost: string[]): void {
  const left = found.filter(
    ({ scope, scopeId }) => scope === 'QUOTA_GROUP' && lost.includes(scopeId),
  );
  assertUnused('edit', left);
  if (left.some(({ inFlight }) => inFlight)) refuse('edit', { code: 'REQUESTS_IN_FLIGHT' });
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
