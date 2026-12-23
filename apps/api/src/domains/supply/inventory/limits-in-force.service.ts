// An edit never takes an account out from under a limit or a supplier's decision that applies now:
// the next request would be served as if it did not exist. The capacity engine says what applies.
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  SUPPLY_CAPACITY_PORT,
  type InventoryRefusalCode,
  type QuotaScope,
  type ReasonCode,
  type SupplyCapacityPort,
} from '@muxai/contracts';
import { openHolds } from '../capacity/enforcement-holds.service.ts';
import { lockCounters, readScopeStates, scopeKeys } from '../capacity/scope-state.ts';
import { chainOf } from './quota-group-chain.ts';
import { InventoryWork, refused, requirePort, type Tx } from './support.ts';

interface Scopes {
  accountId: string;
  agreementId: string;
  quotaGroupIds: string[];
}
const key = ({ scope, scopeId }: { scope: QuotaScope; scopeId: string }) => `${scope}:${scopeId}`;

@Injectable()
export class LimitsInForceService {
  constructor(
    private readonly work: InventoryWork,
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
    action: string,
    accountId: string | null,
    others: readonly string[],
  ): Promise<void> {
    if (others.length === 0) return;
    const { db } = this.work;
    const own = new Set(
      accountId === null ? [] : scopeKeys(await this.scopesOf(accountId)).map(key),
    );
    for (const other of others) {
      const scopes = await this.scopesOf(other);
      if ((await openHolds(db, scopes)).length > 0) refuse(action, held);
      const lost = new Set(
        scopeKeys(scopes)
          .map(key)
          .filter((scope) => !own.has(scope)),
      );
      const states = await readScopeStates(db, scopes);
      await this.assertUnused(
        action,
        other,
        lost,
        states.filter((state) => lost.has(key(state))),
      );
    }
  }

  private async assertNothingApplies(tx: Tx, scopes: Scopes, lost: string[]): Promise<void> {
    if (lost.length === 0) return;
    // No request can reserve on the account or its groups until this transaction has ended.
    await lockCounters(tx, scopes);
    if ((await openHolds(tx, scopes)).length > 0) refuse('edit', held);
    const states = await readScopeStates(tx, scopes);
    const groups = new Set(lost.map((scopeId) => key({ scope: 'QUOTA_GROUP', scopeId })));
    await this.assertUnused('edit', scopes.accountId, groups, states);
    const running = states.some(
      (state) => state.inFlight > 0 && (state.scope === 'ACCOUNT' || groups.has(key(state))),
    );
    if (running) refuse('edit', { code: 'REQUESTS_IN_FLIGHT' });
  }

  /** `states`: scopes whose exhaustion counts. `lost`: scopes whose usage counts. */
  private async assertUnused(
    action: string,
    accountId: string,
    lost: Set<string>,
    states: { exhaustedUntil: Date | null }[],
  ): Promise<void> {
    const now = this.work.now();
    const capacity = requirePort(this.capacity, 'SupplyCapacityPort');
    const view = (await capacity.availability([accountId], { at: now })).get(accountId);
    const windows = (view?.windows ?? []).filter((window) => lost.has(key(window)));
    const blocked = [
      ...states.map((state) => state.exhaustedUntil),
      ...windows.map((window) => window.exhaustedUntil && new Date(window.exhaustedUntil)),
    ].find((until) => until && until > now);
    if (blocked)
      refuse(action, { code: 'LIMIT_EXHAUSTED', params: { until: blocked.toISOString() } });
    const used = windows.find((window) => window.consumed > 0n || window.reserved > 0n);
    if (used)
      refuse(action, {
        code: 'LIMIT_IN_USE',
        params: used.nextResetAt ? { until: used.nextResetAt } : {},
      });
  }

  private async scopesOf(accountId: string): Promise<Scopes> {
    const { db } = this.work;
    const account = await db.supplyAccount.findUniqueOrThrow({ where: { id: accountId } });
    const groups = await linksOf(db, account.agreementId);
    return {
      accountId,
      agreementId: account.agreementId,
      quotaGroupIds: chainOf(groups, account.quotaGroupId).map((group) => group.id),
    };
  }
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
