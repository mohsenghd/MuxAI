// Supplier capacity held for one gateway attempt and closed exactly once.
//
//   reserve -> HELD -> settle  -> SETTLED
//                   -> release -> RELEASED     nothing reached the supplier
//                   -> sweeper -> RELEASED     expired, never dispatched
//                              -> RECONCILE    expired after dispatch; the hold counts as an estimate
//   RECONCILE -> settle, or an operator -> SETTLED or RELEASED, once: the result replaces the estimate
//
// Lock order: the reservation, then quota definitions by ID, then counters, then enforcement holds,
// then overflow caps by ID.
// Every transition is one transaction, so a crash leaves either the old state or the new one.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { worstCaseOverflowCost } from '@muxai/billing';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  isCapacitySupplyType,
  ROUTABLE_ACCOUNT_STATES,
} from '@muxai/contracts';
import type {
  AuditPort,
  CapacityEstimate,
  CapacityReserveInput,
  CapacityReserveResult,
  CapacityScopes,
  CapacitySettleInput,
  CapacitySettlement,
  Clock,
  NormalizedUsage,
  Principal,
  ResolveCapacityReservation,
  SupplierBalanceReport,
  SupplyFailureClass,
  UsageSource,
} from '@muxai/contracts';
import type {
  Prisma,
  SupplyCapacityReservation,
  SupplyCapacityReservationHold,
  SupplyOverflowUsage,
  SupplyUsageEventKind,
} from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AccountStateService } from './account-state.service.ts';
import {
  assertKeepBack,
  refusal,
  reserveRefusal,
  uncontrolled,
  type Refusal,
} from './admission.ts';
import { inTransaction, isUniqueViolation, type Tx } from './database.ts';
import { EnforcementHoldsService, openHolds } from './enforcement-holds.service.ts';
import { markExhausted, type Demand, type Exhaustion } from './exhaustion.ts';
import {
  bounds,
  confirmedExposure,
  gapsOf,
  mayOverflow,
  needsWorstCase,
  underGate,
} from './overage-gate.ts';
import { OverageService, sellerSide } from './overage.service.ts';
import { holdSellerSide } from './seller-stops.service.ts';
import {
  capRefusal,
  closeOverflow,
  ensureAgreementRow,
  holdOnCaps,
  lockCaps,
  NOTHING_METERED,
  overageOf,
  readCaps,
  roomOf,
  splitOf,
  storedPrices,
  tightestCap,
  withOverflow,
  type Cap,
  type Part,
} from './overflow.ts';
import {
  appliesTo,
  confidenceOf,
  count,
  hold,
  loadStates,
  sum,
  lockDefinitions,
  uncount,
  unhold,
  type QuotaState,
} from './quota-state.ts';
import {
  amountIn,
  mapQuantities,
  maximumOf,
  QUOTA_DIMENSIONS,
  quantitiesOf,
  refusedOf,
  type Quantities,
} from './quota-units.ts';
import { countInFlight, lockCounters, poolLoad, readScopeStates } from './scope-state.ts';

/** Beyond the route's total timeout, so the sweeper never takes a request that still runs. */
const EXPIRY_MARGIN_MS = 60_000;
const SWEEP_BATCH = 100;

type Reservation = SupplyCapacityReservation & {
  holds: SupplyCapacityReservationHold[];
  /** Only of an account with an authorized overflow. */
  overflow: SupplyOverflowUsage | null;
};

/** What an attempt used, and how well that is known. */
interface Finding {
  quantities: Quantities;
  source: UsageSource;
  /** Taken from the estimate, which does not say which part of the input was cached. */
  fromEstimate: boolean;
  /** Nobody counted the attempt: this is the most it may have used. */
  upperBound?: boolean;
  /** The supplier's own count, as it came. */
  measured?: NormalizedUsage;
  /** Counted by the gateway: the supplier may have counted up to this. */
  atMost?: Quantities;
  /** The supplier refused to serve the request; it counts all the same, but costs nothing extra. */
  notServed?: boolean;
}

/** The operator who decided what became of a recovered attempt. */
interface Review {
  operatorUserId: string;
  reason: string;
}

interface Closing {
  closed: SupplyCapacityReservation;
  demands: Demand[];
  now: Date;
  overflow: SupplyOverflowUsage | null;
  /** Metered use of a request that was admitted as one that cannot overflow. */
  unforeseen: boolean;
}

/** QUOTA_EXHAUSTED and AWAITING_RESET only show the block that `reserve` has decided about. */
const MAY_SEND: string[] = [...ROUTABLE_ACCOUNT_STATES, 'QUOTA_EXHAUSTED', 'AWAITING_RESET'];

@Injectable()
export class CapacityReservationsService {
  private readonly logger = new Logger('SupplyCapacity');

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    private readonly enforcement: EnforcementHoldsService,
    private readonly accountStates: AccountStateService,
    private readonly overage: OverageService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ---------------------------------------------------------------- reserve

  async reserve(input: CapacityReserveInput): Promise<CapacityReserveResult> {
    const { accountId } = input.source;
    if (accountId === null) {
      throw AppError.badRequest('NOT_A_CAPACITY_SOURCE', 'This source has no supply account');
    }
    if (!Number.isSafeInteger(input.holdForMs) || input.holdForMs <= 0) {
      throw AppError.badRequest('INVALID_HOLD', 'holdForMs must be a positive whole number');
    }
    assertKeepBack(input.keepBack ?? null);
    const maximum = maximumOf(input.estimate);
    const scopes = await this.scopes.of(accountId);
    if (!scopes) {
      return { ok: false, reason: 'no_quota_defined', limitedBy: { kind: 'none' }, resetsAt: null };
    }
    // Asked before the transaction, which may use no second connection.
    const balance =
      scopes.overage && underGate(scopes.overage) ? await this.overage.balanceOf(accountId) : null;
    if (input.dryRun) return this.admit(this.prisma.client, input, scopes, maximum, balance);

    const earlier = await this.earlier(input, accountId);
    if (earlier) return earlier;
    try {
      return await inTransaction(this.prisma.client, (tx) =>
        this.admit(tx, input, scopes, maximum, balance),
      );
    } catch (error) {
      // The same attempt was reserved in parallel; everything here was rolled back.
      const winner = isUniqueViolation(error) ? await this.earlier(input, accountId) : null;
      if (winner) return winner;
      throw error;
    }
  }

  /** Repeating a reserve returns the same hold. An attempt number is never used for another one. */
  private async earlier(
    { requestId, attempt }: CapacityReserveInput,
    accountId: string,
  ): Promise<CapacityReserveResult | null> {
    const found = await this.prisma.client.supplyCapacityReservation.findUnique({
      where: { requestId_attempt: { requestId, attempt } },
      include: { overflow: { select: { heldCost: true } } }, // read only when it is a repetition
    });
    if (!found) return null;
    if (found.state !== 'HELD' || found.dispatchedAt !== null || found.accountId !== accountId) {
      throw AppError.conflict(
        'CAPACITY_ATTEMPT_REUSED',
        'This attempt already has a capacity reservation',
        { requestId, attempt },
      );
    }
    return {
      ok: true,
      reservationId: found.id,
      expiresAt: found.expiresAt.toISOString(),
      ...(found.overflow ? { overflowHeldCost: found.overflow.heldCost } : {}),
    };
  }

  private async admit(
    tx: Tx,
    input: CapacityReserveInput,
    scopes: CapacityScopes,
    maximum: Quantities,
    balance: SupplierBalanceReport | null,
  ): Promise<CapacityReserveResult> {
    const { modelId, dryRun = false } = input;
    const definitions = dryRun
      ? await tx.supplyQuotaDefinition.findMany({
          where: appliesTo(scopes, modelId),
          orderBy: { id: 'asc' },
        })
      : await lockDefinitions(tx, scopes, modelId);
    if (!dryRun) await lockCounters(tx, scopes);
    const pool = await poolLoad(tx, input.source.poolId, scopes.poolMaxConcurrency, !dryRun);
    // Read the time only now: waiting for the locks may have taken a while.
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + input.holdForMs + EXPIRY_MARGIN_MS);
    const rate = overflowRate(input, scopes);
    const wanted = (await loadStates(tx, definitions, now)).map((state) => ({
      state,
      amount: amountIn(state.definition, maximum, modelId, true),
      beyond: 0n,
    }));
    const demands = wanted.map((demand) => (rate ? withOverflow(demand) : demand));
    const beyond = demands.some((demand) => demand.beyond > 0n);
    let refused = refusal({
      scopes,
      contractual: isCapacitySupplyType(input.source.supplyType),
      holds: await openHolds(tx, scopes),
      scopeStates: await readScopeStates(tx, scopes),
      demands,
      pool,
      now,
    });
    // Of what the request would take in all: its reserve does not send a request into the overflow.
    refused ??= reserveRefusal(wanted, input.keepBack ?? null);
    if (!rate && !refused) {
      const drawnOn = wanted.filter(({ amount }) => amount > 0n);
      const definitions = drawnOn.map(({ state }) => state.definition);
      if (needsWorstCase(scopes.overage, definitions)) refused = uncontrolled();
    }
    refused ??= await this.overageRefusal(tx, input, scopes, demands, balance, now);
    let caps: Cap[] = [];
    if (!refused && rate) {
      // Last of all locks, and only for a request that really goes beyond the prepaid amount.
      if (!dryRun) await ensureAgreementRow(tx, scopes.agreementId, now);
      caps =
        beyond && !dryRun
          ? await lockCaps(tx, scopes, rate.cap)
          : await readCaps(tx, scopes, rate.cap);
      const tightest = tightestCap(caps, now);
      if (beyond && roomOf(tightest, now) < rate.cost) refused = capRefusal(tightest);
    }
    if (refused) {
      return { ok: false, ...refused, resetsAt: refused.resetsAt?.toISOString() ?? null };
    }
    const heldCost = rate && beyond ? rate.cost : 0n;
    const admitted = {
      ok: true as const,
      expiresAt: expiresAt.toISOString(),
      ...(rate ? { overflowHeldCost: heldCost } : {}),
    };
    if (dryRun) return { ...admitted, reservationId: 'dry-run' };

    const holds: Prisma.SupplyCapacityReservationHoldUncheckedCreateWithoutReservationInput[] = [];
    for (const { state, amount, beyond: overflowAmount } of demands) {
      const windowId = await hold(tx, state, amount, now);
      holds.push({ definitionId: state.definition.id, windowId, amount, overflowAmount });
    }
    await countInFlight(tx, scopes, 1);
    const { id } = await tx.supplyCapacityReservation.create({
      data: {
        requestId: input.requestId,
        attempt: input.attempt,
        accountId: scopes.accountId,
        agreementId: scopes.agreementId,
        quotaGroupIds: scopes.quotaGroupIds,
        poolId: input.source.poolId,
        providerId: input.source.providerId,
        routeId: input.source.routeId,
        modelId,
        workspaceId: input.workspaceId,
        estimate: { ...input.estimate },
        createdAt: now,
        expiresAt,
        holds: { create: holds },
      },
    });
    if (rate) {
      if (beyond) await holdOnCaps(tx, caps, heldCost, now);
      // Also without a hold: what turns out to be metered in the end is counted on the caps.
      await tx.supplyOverflowUsage.create({
        data: {
          reservationId: id,
          accountId: scopes.accountId,
          capIds: caps.flatMap(({ row }) => (row ? [row.id] : [])),
          heldCost,
          unitCosts: storedPrices(rate.unitCosts),
          costRateId: rate.costRateId,
          createdAt: now,
        },
      });
    }
    return { ...admitted, reservationId: id };
  }

  /** What the money on the seller's side says against a request that the limits would admit. */
  private async overageRefusal(
    tx: Tx,
    { modelId, source, dryRun }: CapacityReserveInput,
    scopes: CapacityScopes,
    demands: Demand[],
    balance: SupplierBalanceReport | null,
    now: Date,
  ): Promise<Refusal | null> {
    const { overage: facts, accountId } = scopes;
    if (!facts) return null;
    if (underGate(facts)) {
      // Only a limit that this very request counts against bounds anything.
      const definitions = demands
        .filter(({ state, amount }) => amount > 0n && bounds(state.definition, modelId, facts, now))
        .map(({ state }) => state.definition);
      if (!dryRun) await holdSellerSide(tx, accountId);
      const side = await sellerSide(tx, accountId, balance);
      return gapsOf(facts, [modelId], definitions, side, now).length === 0 ? null : uncontrolled();
    }
    if (!mayOverflow(facts) || facts.overage === 'HARD_STOP' || source.accountId === null)
      return null;
    // The seller can take this money without MuxAI seeing it: every cap has to allow for it.
    const exposure = confirmedExposure(await sellerSide(tx, accountId, null), now);
    if (exposure === null) return null;
    const caps = await readCaps(tx, scopes, facts.overflowCap!);
    const lowest = caps.reduce((a, b) => (a.limit <= b.limit ? a : b));
    return lowest.limit < exposure ? capRefusal(lowest) : null;
  }

  /**
   * One statement decides against the sweeper, and against an enforcement hold, a suspended
   * agreement, an account, a pool, its member, a connection or a mapped model taken out of service
   * since the source was chosen: whatever an operator stopped before this statement is not used
   * after it. Groups count that the reservation ran in, and groups that the account has joined
   * since. The weight of a member is no stop.
   * An account that turned DEGRADED meanwhile may still send: that is a preference of the pool about
   * quality, answered when the source was chosen, and no limit of what the agreement covers.
   */
  async markDispatched(reservationId: string): Promise<boolean> {
    const now = this.clock.now();
    const changed = await this.prisma.client.$executeRaw`
      UPDATE supply_capacity_reservations r SET dispatched_at = COALESCE(dispatched_at, ${now})
       WHERE id = ${reservationId} AND state = 'HELD' AND expires_at > ${now}
         AND NOT EXISTS (
           SELECT 1 FROM supply_enforcement_holds h
            WHERE h.lifted_at IS NULL
              AND ((h.scope = 'ACCOUNT' AND h.scope_id = r.account_id)
                OR (h.scope = 'QUOTA_GROUP' AND (h.scope_id = ANY(r.quota_group_ids)
                  OR h.scope_id IN (
                    WITH RECURSIVE above (id) AS (
                      SELECT quota_group_id FROM supply_accounts WHERE id = r.account_id
                       UNION
                      SELECT g.parent_group_id FROM supply_quota_groups g JOIN above USING (id))
                    SELECT id FROM above WHERE id IS NOT NULL)))
                OR (h.scope = 'AGREEMENT' AND h.scope_id = r.agreement_id)))
         AND NOT EXISTS (
           SELECT 1 FROM supplier_agreements g
            WHERE g.id = r.agreement_id AND g.status <> 'APPROVED')
         AND NOT EXISTS (
           SELECT 1 FROM supply_accounts a
            WHERE a.id = r.account_id
              AND (NOT a.routing_enabled OR a.state::text <> ALL(${MAY_SEND})))
         AND NOT EXISTS (
           SELECT 1 FROM supply_accounts a
            WHERE a.id = r.account_id AND a.dedicated_workspace_id <> r.workspace_id)
         -- The way it came: still a member, and still open for this workspace and this model.
         AND NOT EXISTS (
           SELECT 1 FROM supply_pools p
            WHERE p.id = r.pool_id
              AND (p.status <> 'ACTIVE'
                OR (p.workspaces_restricted AND r.workspace_id <> ALL(p.authorized_workspace_ids))
                OR (p.models_restricted AND r.model_id <> ALL(p.model_ids))
                OR (p.dedicated_workspace_id <> r.workspace_id AND NOT p.shared_overflow_allowed)
                OR NOT EXISTS (
                  SELECT 1 FROM supply_pool_members m
                   WHERE m.pool_id = p.id AND m.account_id = r.account_id AND m.enabled)))
         -- The connection, and the model on it.
         AND NOT EXISTS (
           SELECT 1 FROM gateway_providers c WHERE c.id = r.provider_id AND NOT c.enabled)
         AND NOT EXISTS (
           SELECT 1 FROM provider_routes t WHERE t.id = r.route_id AND NOT t.enabled)
         -- What was confirmed about the seller when it was admitted, and withdrawn or run out since.
         AND NOT EXISTS (
           SELECT 1 FROM supply_overage_controls c
            WHERE c.account_id = r.account_id
              AND ((NOT c.in_force AND c.created_at >= r.created_at)
                OR (c.in_force AND c.valid_until > r.created_at AND c.valid_until <= ${now}
                  AND NOT EXISTS (
                    SELECT 1 FROM supply_overage_controls newer
                     WHERE newer.account_id = c.account_id AND newer.kind = c.kind
                       AND newer.created_at > c.created_at))))
         -- Or the seller reported money since, after an operator had confirmed that there is none.
         AND NOT EXISTS (
           SELECT 1 FROM supply_balance_snapshots b JOIN supply_balance_lines l ON l.snapshot_id = b.id
            WHERE b.account_id = r.account_id AND b.received_at >= r.created_at AND l.total ~ '[1-9]'
              AND EXISTS (
                SELECT 1 FROM supply_overage_controls zero
                 WHERE zero.account_id = b.account_id AND zero.kind = 'SELLER_BALANCE'
                   AND zero.in_force AND zero.exposure_cost = 0 AND zero.as_of < b.reported_at))`;
    return changed === 1;
  }

  // ---------------------------------------------------------------- settle and release

  async settle(input: CapacitySettleInput): Promise<CapacitySettlement> {
    const { settlement, exhausted } = await inTransaction<{
      settlement: CapacitySettlement;
      exhausted?: { accountId: string; exhaustion: Exhaustion };
    }>(this.prisma.client, async (tx) => {
      const reservation = await this.lock(tx, input.reservationId);
      const { state } = reservation;
      if (state === 'SETTLED' || (state === 'RELEASED' && !input.reachedProvider)) {
        const unforeseen =
          !reservation.overflow && reservation.holds.some((h) => (h.overflowConsumed ?? 0n) > 0n);
        return { settlement: settlementOf(reservation, unforeseen) };
      }
      if (state === 'HELD' && !input.reachedProvider) {
        return { settlement: await this.free(tx, reservation, 'NOT_REACHED') };
      }
      const finding = input.reachedProvider ? findingOf(input, reservation) : null;
      const { closed, demands, now, overflow, unforeseen } =
        state === 'RECONCILE' || finding === null
          ? await this.replaceEstimate(tx, reservation, finding)
          : await this.close(tx, reservation, finding, input.failure ?? null);
      const exhaustion = finding
        ? await this.heedSupplier(tx, reservation, input, demands, now)
        : null;
      return {
        settlement: settlementOf({ ...closed, overflow }, unforeseen),
        ...(exhaustion ? { exhausted: { accountId: reservation.accountId, exhaustion } } : {}),
      };
    });
    // Only now that the block is stored; showing it can fail without weakening it.
    if (exhausted) await this.accountStates.announce(exhausted.accountId, exhausted.exhaustion);
    return settlement;
  }

  /** An operator closes a recovered attempt. The amounts it counted are corrected once. */
  async resolve(
    reservationId: string,
    decision: ResolveCapacityReservation,
    review: Review,
    principal: Principal,
  ): Promise<SupplyCapacityReservation> {
    return inTransaction(this.prisma.client, async (tx) => {
      const reservation = await this.lock(tx, reservationId);
      if (reservation.state !== 'RECONCILE') {
        throw AppError.conflict(
          'CAPACITY_NOT_IN_RECONCILE',
          'Only an attempt that waits for reconciliation can be resolved',
          { state: reservation.state },
        );
      }
      const finding = decidedBy(decision, reservation);
      const { closed } = await this.replaceEstimate(tx, reservation, finding, review);
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action: 'supply.capacity_resolved',
          targetType: 'supply_capacity_reservation',
          targetId: reservationId,
          metadata: {
            ...decision,
            ...review,
            accountId: reservation.accountId,
            requestId: reservation.requestId,
            attempt: reservation.attempt,
          },
        },
        { transaction: tx },
      );
      return closed;
    });
  }

  private async close(
    tx: Tx,
    reservation: Reservation,
    finding: Finding,
    failure: SupplyFailureClass | null,
  ): Promise<Closing> {
    const { demands, now, overflow, unforeseen } = await this.consume(tx, reservation, finding);
    await this.record(tx, reservation, 'USAGE', finding, now);
    const closed = await tx.supplyCapacityReservation.update({
      where: { id: reservation.id },
      data: {
        state: 'SETTLED',
        // Released by mistake, but the supplier was reached: the usage counts all the same.
        stateReason: reservation.state === 'RELEASED' ? 'SETTLED_AFTER_RELEASE' : failure,
        usageSource: finding.source,
        closedAt: now,
      },
    });
    return { closed, demands, now, overflow, unforeseen };
  }

  /** What the supplier's refusal means for the next requests, in the same transaction. */
  private async heedSupplier(
    tx: Tx,
    reservation: Reservation,
    { failure, quotaSignal }: CapacitySettleInput,
    demands: Demand[],
    now: Date,
  ): Promise<Exhaustion | null> {
    const exhaustion =
      failure === 'QUOTA_EXHAUSTED' || quotaSignal
        ? await markExhausted(tx, reservation, demands, quotaSignal ?? null, now)
        : null;
    if (failure === 'AUTHENTICATION' || failure === 'POLICY_RESTRICTION') {
      const { accountId, requestId, attempt } = reservation;
      await this.enforcement.placeIn(
        tx,
        { scope: 'ACCOUNT', scopeId: accountId },
        {
          cause: failure,
          originAccountId: accountId,
          origin: reservation,
          detail: `request ${requestId}, attempt ${attempt}`,
        },
      );
    }
    return exhaustion;
  }

  async release(reservationId: string, reason: string): Promise<void> {
    await inTransaction(this.prisma.client, async (tx) => {
      const reservation = await this.lock(tx, reservationId);
      if (reservation.state !== 'HELD') return;
      if (reservation.dispatchedAt !== null) {
        throw AppError.conflict(
          'CAPACITY_ALREADY_DISPATCHED',
          'A dispatched attempt is settled, not released',
        );
      }
      await this.free(tx, reservation, reason);
    });
  }

  /** Counts usage in the windows current now and gives back the hold. */
  private async consume(
    tx: Tx,
    reservation: Reservation,
    finding: Finding,
  ): Promise<Omit<Closing, 'closed'>> {
    const { quantities, source, fromEstimate } = finding;
    const { modelId, holds } = reservation;
    // Also limits defined since the reservation: the supplier counts this request there too.
    const definitions = await lockDefinitions(
      tx,
      reservation,
      modelId,
      holds.map((h) => h.definitionId),
    );
    if (reservation.state === 'HELD') await this.giveBack(tx, reservation);
    const now = this.clock.now();
    const demands = (await loadStates(tx, definitions, now)).map((state) => ({
      state,
      // Before a bundle starts, the supplier counts nothing on it.
      amount:
        state.outside === 'NOT_STARTED'
          ? 0n
          : amountIn(state.definition, quantities, modelId, fromEstimate),
    }));
    const estimates = await openEstimates(
      tx,
      demands.map(({ state }) => state),
      reservation.id,
    );
    const parts: Part[] = [];
    for (const { state, amount } of demands) {
      let prepaid = amount;
      let beyond: bigint | null = null;
      if (state.definition.overflowMetered) {
        const part = partOf(state, amount, atMostIn(state, finding, modelId), reservation, {
          share: holds.find((h) => h.definitionId === state.definition.id)?.amount ?? 0n,
          estimated: estimates.get(state.definition.id) ?? 0n,
        });
        parts.push(part);
        if (reservation.overflow) prepaid = part.counted;
        beyond = beyondOf(part, reservation, finding);
      }
      const counted = await count(tx, state, prepaid, source, now);
      const key = { reservationId: reservation.id, definitionId: state.definition.id };
      const figures = {
        consumed: prepaid,
        overflowConsumed: beyond,
        usageSource: source,
        countedWindowId: counted.windowId,
        countedBucketAt: counted.bucketAt,
        countedAt: now,
      };
      await tx.supplyCapacityReservationHold.upsert({
        where: { reservationId_definitionId: key },
        create: { ...key, windowId: counted.windowId, amount: 0n, ...figures },
        update: figures,
      });
    }
    const overflow = await this.closeOverflow(tx, reservation, parts, finding, now);
    return { demands, now, overflow, unforeseen: isUnforeseen(parts, reservation, finding) };
  }

  /** Divides the attempt between prepaid and metered and settles its hold on the caps, once. */
  private async closeOverflow(
    tx: Tx,
    { overflow }: Reservation,
    parts: Part[],
    finding: Finding | null,
    now: Date,
  ): Promise<SupplyOverflowUsage | null> {
    // A cost that billing has established stands.
    if (!overflow || overflow.resolvedAt) return overflow;
    if (overflow.closedAt && (await this.answeredByBilling(tx, overflow.reservationId))) {
      return overflow;
    }
    const closing = finding
      ? splitOf(overflow, parts, {
          measured: finding.measured ?? null,
          atMost: finding.atMost ?? finding.quantities,
          notServed: finding.notServed ?? false,
        })
      : NOTHING_METERED;
    return closeOverflow(tx, overflow, closing, now);
  }

  /**
   * An operator closed this request in billing while it stood here as all prepaid. Nobody would ever
   * be asked again about what a late result says. Read only: the table belongs to billing.
   */
  private async answeredByBilling(tx: Tx, capacityReservationId: string): Promise<boolean> {
    const answered = await tx.usageAttempt.findFirst({
      where: { capacityReservationId, overflowResolvedCost: { not: null } },
      select: { id: true },
    });
    return answered !== null;
  }

  /** The definitions of the holds must be locked. */
  private async giveBack(tx: Tx, reservation: Reservation): Promise<void> {
    for (const { windowId, amount } of reservation.holds) await unhold(tx, windowId, amount);
    await lockCounters(tx, reservation);
    await countInFlight(tx, reservation, -1);
  }

  private async free(
    tx: Tx,
    reservation: Reservation,
    reason: string,
  ): Promise<CapacitySettlement> {
    await lockDefinitions(
      tx,
      null,
      null,
      reservation.holds.map((h) => h.definitionId),
    );
    await this.giveBack(tx, reservation);
    const now = this.clock.now();
    await this.closeOverflow(tx, reservation, [], null, now);
    const released = await tx.supplyCapacityReservation.update({
      where: { id: reservation.id },
      data: { state: 'RELEASED', stateReason: reason, closedAt: now },
    });
    return settlementOf({ ...released, overflow: null });
  }

  /** `null`: it turned out that the request never reached the supplier. */
  private async replaceEstimate(
    tx: Tx,
    reservation: Reservation,
    finding: Finding | null,
    review?: Review,
  ): Promise<Closing> {
    const definitions = await lockDefinitions(
      tx,
      null,
      null,
      reservation.holds.map((h) => h.definitionId),
    );
    const now = this.clock.now();
    const demands: Demand[] = [];
    const parts: Part[] = [];
    const states = await loadStates(tx, definitions, now);
    const estimates = await openEstimates(tx, states, reservation.id);
    for (const state of states) {
      const { definition } = state;
      const held = reservation.holds.find((h) => h.definitionId === definition.id);
      if (!held?.countedWindowId || !held.countedAt || held.consumed === null) continue;
      const estimated = held.consumed;
      const used = finding
        ? amountIn(definition, finding.quantities, reservation.modelId, finding.fromEstimate)
        : 0n;
      const source = finding?.source ?? 'MEASURED';
      demands.push({ state, amount: used });
      const where = {
        reservationId_definitionId: {
          reservationId: reservation.id,
          definitionId: definition.id,
        },
      };
      let actual = used;
      if (definition.overflowMetered) {
        const most = finding ? atMostIn(state, finding, reservation.modelId) : 0n;
        // What the estimate had taken of the prepaid amount is this attempt's own.
        const part = partOf(state, used, most, reservation, {
          share: estimated,
          own: estimated,
          estimated: estimates.get(definition.id) ?? 0n,
        });
        parts.push(part);
        if (reservation.overflow) actual = part.counted;
        await tx.supplyCapacityReservationHold.update({
          where,
          data: { overflowConsumed: beyondOf(part, reservation, finding) },
        });
      }
      if (actual === estimated) continue;

      let adopted = true;
      if (actual > estimated) {
        const counted = await count(tx, state, actual - estimated, source, now);
        await tx.supplyCapacityReservationHold.update({
          where,
          data: {
            consumed: actual,
            usageSource: source,
            countedWindowId: counted.windowId,
            countedBucketAt: counted.bucketAt,
            countedAt: now,
          },
        });
      } else {
        const window = await tx.supplyQuotaWindow.findUniqueOrThrow({
          where: { id: held.countedWindowId },
        });
        // A report received since then already replaced the estimate by the supplier's figure.
        adopted = window.lastSyncAt === null || window.lastSyncAt < held.countedAt;
        if (adopted) {
          await uncount(
            tx,
            { windowId: window.id, bucketAt: held.countedBucketAt },
            estimated - actual,
          );
          await tx.supplyCapacityReservationHold.update({
            where,
            data: { consumed: actual, usageSource: source },
          });
        }
      }
      await tx.supplyReconciliation.create({
        data: {
          ...(review ? { kind: 'MANUAL', ...review } : { kind: 'LATE_SETTLEMENT' }),
          definitionId: definition.id,
          windowId: held.countedWindowId,
          accountId: reservation.accountId,
          reservationId: reservation.id,
          previousConsumed: estimated,
          previousUsageSource: 'ESTIMATED',
          reportedConsumed: actual,
          usageSource: source,
          resultingConsumed: adopted ? actual : estimated,
          adopted,
          asOf: now,
          createdAt: now,
        },
      });
    }

    const recovered = await tx.supplyUsageEvent.findUniqueOrThrow({
      where: { reservationId_kind: { reservationId: reservation.id, kind: 'RECOVERED' } },
    });
    await this.record(
      tx,
      reservation,
      'REVERSAL',
      {
        quantities: mapQuantities(recovered, (n) => -n),
        source: 'ESTIMATED',
        fromEstimate: true,
        upperBound: true,
      },
      now,
    );
    if (finding) {
      await this.record(tx, reservation, 'USAGE', finding, now);
    }
    // An operator who decides about the capacity has not seen the bill: billing closes the cost. One
    // that was prepaid when it was lost opens all the same if others have used its room since.
    const fitsNoMore = parts.some((p) => p.actual > 0n && (p.beyondAtMost > 0n || p.doubtful));
    const overflow =
      review && !(reservation.overflow?.split === 'NONE' && fitsNoMore)
        ? reservation.overflow
        : await this.closeOverflow(tx, reservation, parts, finding, now);
    const closed = await tx.supplyCapacityReservation.update({
      where: { id: reservation.id },
      data: {
        state: finding ? 'SETTLED' : 'RELEASED',
        stateReason: review ? 'RESOLVED_BY_OPERATOR' : 'SETTLED_LATE',
        usageSource: finding?.source ?? null,
        closedAt: now,
      },
    });
    const unforeseen = isUnforeseen(parts, reservation, finding);
    return { closed, demands, now, overflow, unforeseen };
  }

  private async record(
    tx: Tx,
    r: Reservation,
    kind: SupplyUsageEventKind,
    { quantities, source, upperBound = false }: Finding,
    occurredAt: Date,
  ): Promise<void> {
    await tx.supplyUsageEvent.create({
      data: {
        reservationId: r.id,
        kind,
        requestId: r.requestId,
        attempt: r.attempt,
        accountId: r.accountId,
        agreementId: r.agreementId,
        poolId: r.poolId,
        providerId: r.providerId,
        modelId: r.modelId,
        workspaceId: r.workspaceId,
        ...mapQuantities(quantities, (n) => n),
        usageSource: source,
        upperBound,
        occurredAt,
      },
    });
  }

  private async lock(tx: Tx, reservationId: string): Promise<Reservation> {
    // A posted invoice may add an overflow to a closed reservation. Always read it in a
    // fresh statement after locking a closed row. In-flight requests still use the fast path.
    const [locked] = await tx.$queryRaw<{ readOverflow: boolean }[]>`
      SELECT r.state IN ('SETTLED', 'RELEASED') OR
             EXISTS (SELECT 1 FROM supply_overflow_usages u WHERE u.reservation_id = r.id) AS "readOverflow"
        FROM supply_capacity_reservations r WHERE r.id = ${reservationId} FOR UPDATE OF r`;
    if (!locked) throw AppError.notFound('Capacity reservation not found');
    const where = { id: reservationId };
    return locked.readOverflow
      ? tx.supplyCapacityReservation.findUniqueOrThrow({
          where,
          include: { holds: true, overflow: true },
        })
      : {
          ...(await tx.supplyCapacityReservation.findUniqueOrThrow({
            where,
            include: { holds: true },
          })),
          overflow: null,
        };
  }

  // ---------------------------------------------------------------- recovery

  /**
   * Job: close holds whose request will never report back. What was never dispatched is released;
   * what was dispatched may have used everything it held, so that is counted as an estimate.
   */
  async sweepExpired(): Promise<{ released: number; reconciled: number; failed: number }> {
    const result = { released: 0, reconciled: 0, failed: 0 };
    let after: { expiresAt: Date; id: string } | null = null;
    for (;;) {
      const expired: { id: string; expiresAt: Date }[] =
        await this.prisma.client.supplyCapacityReservation.findMany({
          where: {
            state: 'HELD',
            expiresAt: { lte: this.clock.now() },
            ...(after
              ? {
                  OR: [
                    { expiresAt: { gt: after.expiresAt } },
                    { expiresAt: after.expiresAt, id: { gt: after.id } },
                  ],
                }
              : {}),
          },
          select: { id: true, expiresAt: true },
          orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
          take: SWEEP_BATCH,
        });
      for (const { id } of expired) {
        try {
          const outcome = await this.recover(id);
          if (outcome) result[outcome] += 1;
        } catch (error) {
          // One broken row must not keep the others from being recovered.
          result.failed += 1;
          this.logger.error(`reservation=${id} could not be recovered: ${describeError(error)}`);
        }
      }
      after = expired.at(-1) ?? null;
      if (!after || expired.length < SWEEP_BATCH) return result;
    }
  }

  /** Reservations in RECONCILE, and when the oldest of them was parked; `null` = there is none. */
  async waitingForOperator(): Promise<{ count: number; oldestSince: Date | null }> {
    const { _count, _min } = await this.prisma.client.supplyCapacityReservation.aggregate({
      where: { state: 'RECONCILE' },
      _count: true,
      _min: { closedAt: true },
    });
    return { count: _count, oldestSince: _min.closedAt };
  }

  private recover(reservationId: string): Promise<'released' | 'reconciled' | null> {
    return inTransaction(this.prisma.client, async (tx) => {
      const reservation = await this.lock(tx, reservationId);
      if (reservation.state !== 'HELD') return null;
      if (reservation.dispatchedAt === null) {
        await this.free(tx, reservation, 'UNDISPATCHED');
        return 'released';
      }
      const finding = wholeHold(reservation);
      const { now } = await this.consume(tx, reservation, finding);
      await this.record(tx, reservation, 'RECOVERED', finding, now);
      await tx.supplyCapacityReservation.update({
        where: { id: reservation.id },
        data: {
          state: 'RECONCILE',
          stateReason: 'EXPIRED_AFTER_DISPATCH',
          usageSource: finding.source,
          closedAt: now,
        },
      });
      return 'reconciled';
    });
  }
}

/** Answers that say the request was turned away, not that it failed while it was being served. */
const NOT_SERVED: SupplyFailureClass[] = [
  'QUOTA_EXHAUSTED',
  'SUBSCRIPTION_EXPIRED',
  'UNSUPPORTED_MODEL',
  'AUTHENTICATION',
  'POLICY_RESTRICTION',
];

const estimateOf = (reservation: Reservation): CapacityEstimate =>
  reservation.estimate as unknown as CapacityEstimate;

function wholeHold(reservation: Reservation): Finding {
  return {
    quantities: maximumOf(estimateOf(reservation)),
    source: 'ESTIMATED',
    fromEstimate: true,
    upperBound: true,
  };
}

/** `null`: the operator established that nothing reached the supplier. */
function decidedBy(decision: ResolveCapacityReservation, reservation: Reservation): Finding | null {
  switch (decision.outcome) {
    case 'NOT_SENT':
      return null;
    case 'KEEP_ESTIMATE':
      return wholeHold(reservation);
    case 'CONFIRM_USAGE': {
      const { requests, inputTokens, outputTokens, images, audioMs, videoMs } = decision;
      return {
        quantities: maximumOf({
          requests,
          inputTokens,
          maxOutputTokens: outputTokens,
          images,
          audioMs,
          videoMs,
        }),
        source: 'MANUALLY_CONFIRMED',
        fromEstimate: true,
      };
    }
  }
}

/** Reported usage always wins. Without it, an attempt counts as much as it may have used. */
function findingOf(input: CapacitySettleInput, reservation: Reservation): Finding {
  const { usage, definitiveError } = input;
  if (usage?.source === 'provider') {
    return {
      quantities: quantitiesOf(usage),
      source: 'MEASURED',
      fromEstimate: false,
      measured: usage, // unchanged: billing compares it with the usage of the attempt
    };
  }
  if (definitiveError) {
    return {
      quantities: refusedOf(estimateOf(reservation)),
      source: 'ESTIMATED',
      fromEstimate: true,
      notServed: input.failure !== undefined && NOT_SERVED.includes(input.failure),
    };
  }
  // The gateway counts what was delivered when the answer ended on the supplier's side. When nobody
  // knows what the supplier went on to produce, it states no usage, and the whole hold counts.
  if (usage?.source === 'estimated') {
    const quantities = quantitiesOf(usage);
    const maximum = maximumOf(estimateOf(reservation));
    const atMost = Object.fromEntries(
      QUOTA_DIMENSIONS.map((d) => [d, quantities[d] > maximum[d] ? quantities[d] : maximum[d]]),
    ) as unknown as Quantities;
    return { quantities, source: 'ESTIMATED', fromEstimate: true, atMost };
  }
  return wholeHold(reservation);
}

function settlementOf(
  { state, usageSource, overflow }: SupplyCapacityReservation & Pick<Reservation, 'overflow'>,
  unforeseen = false,
): CapacitySettlement {
  return {
    state: state === 'RELEASED' ? 'RELEASED' : 'SETTLED',
    usageSource,
    confidence: usageSource === null ? null : confidenceOf(usageSource),
    ...(overflow && state !== 'RELEASED' ? { overage: overageOf(overflow) } : {}),
    // No cap and no rate stand behind it, so nobody can say more than that it needs an answer.
    ...(unforeseen && state !== 'RELEASED'
      ? { overage: { split: 'UNKNOWN', usage: null, heldCost: 0n } }
      : {}),
  };
}

// ---------------------------------------------------------------- overflow

/**
 * The rate at which this request may go beyond the prepaid amount, and the most it can cost.
 * `null`: nothing may, because the agreement does not authorize it or a price is missing. Where the
 * seller would charge on all the same, the request is refused even if it fits.
 */
function overflowRate(
  { overflow, estimate }: CapacityReserveInput,
  { overage: facts }: CapacityScopes,
) {
  if (!overflow || facts?.commercialMode !== 'HYBRID' || facts.overflowCap === null) return null;
  const cost = worstCaseOverflowCost(estimate, overflow.unitCosts);
  return cost === null ? null : { ...overflow, cap: facts.overflowCap, cost };
}

const notNegative = (n: bigint): bigint => (n < 0n ? 0n : n);

const atMostIn = (state: QuotaState, finding: Finding, modelId: string): bigint =>
  finding.atMost
    ? amountIn(state.definition, finding.atMost, modelId, true)
    : amountIn(state.definition, finding.quantities, modelId, finding.fromEstimate);

/**
 * The request was sent as one beyond this limit, and what the limit covers now may not have been
 * there then: another window, a changed limit, or use that has aged out. Then room that is left now
 * does not say that the seller charged nothing. What other requests gave back does.
 */
function roomIsNew({ holds, createdAt }: Reservation, { definition, row }: QuotaState): boolean {
  const held = holds.find(({ definitionId }) => definitionId === definition.id);
  if (!held?.overflowAmount) return false;
  return (
    definition.windowKind === 'ROLLING' ||
    row?.id !== held.windowId ||
    definition.updatedAt > createdAt
  );
}

/** What a request had of a limit before its result, and what others may turn out not to have used. */
interface Beside {
  share: bigint;
  /** What this very request is counted with already. */
  own?: bigint;
  /** What lost requests that wait for reconciliation are counted with. */
  estimated: bigint;
}

/**
 * Certainly prepaid is only what fits beside the holds and the estimates of others. Between that and
 * what is certainly consumed nobody can tell: the others may have used it or not, and the seller has
 * an order of its own. That part is counted here all the same, so the prepaid amount never shows more
 * than the seller has left; it can be counted with more than there was until the estimates are gone.
 * The safety margin is MuxAI's own caution and says nothing about who pays, so it is left out.
 */
function partOf(
  state: QuotaState,
  actual: bigint,
  atMost: bigint,
  reservation: Reservation,
  { share, own = 0n, estimated }: Beside,
): Part {
  const { allowance, consumed, reserved, outside, exhaustedUntil, stale } = state;
  const others = notNegative(consumed - own);
  const left = (used: bigint): bigint => (outside ? 0n : notNegative(allowance - used));
  const unspent = left(notNegative(others - estimated));
  const room = notNegative(left(others) - reserved);
  return {
    actual,
    counted: actual < unspent ? actual : unspent,
    hadShare: share > 0n,
    beyondAtMost: notNegative(atMost - room),
    doubtful: exhaustedUntil !== null || outside !== null || roomIsNew(reservation, state),
    stale,
  };
}

/**
 * Per metered limit, what the other requests in RECONCILE are counted with on it now. A figure of the
 * supplier that came later has replaced them. The definitions are locked, so none is added meanwhile.
 */
async function openEstimates(
  tx: Tx,
  states: QuotaState[],
  reservationId: string,
): Promise<Map<string, bigint>> {
  const metered = states.filter(({ definition }) => definition.overflowMetered);
  if (metered.length === 0) return new Map();
  const holds = await tx.supplyCapacityReservationHold.findMany({
    where: {
      definitionId: { in: metered.map(({ definition }) => definition.id) },
      countedWindowId: { in: metered.flatMap(({ row }) => (row ? [row.id] : [])) },
      consumed: { gt: 0n },
      reservationId: { not: reservationId },
      reservation: { state: 'RECONCILE' },
    },
    select: { definitionId: true, consumed: true, countedAt: true, countedBucketAt: true },
  });
  return new Map(
    metered.map(({ definition, lastSyncAt, buckets }) => {
      const live = holds.filter(
        (h) =>
          h.definitionId === definition.id &&
          (lastSyncAt === null || lastSyncAt < h.countedAt!) &&
          (definition.windowKind !== 'ROLLING' ||
            buckets.some(({ startsAt }) => startsAt.getTime() === h.countedBucketAt?.getTime())),
      );
      return [definition.id, sum(live.map((h) => h.consumed!))];
    }),
  );
}

/** Without an overflow record the whole amount stays on the limit; this is what was too much. */
function beyondOf(
  { actual, counted }: Part,
  { overflow }: Reservation,
  finding: Finding | null,
): bigint | null {
  const free = finding === null || finding.notServed === true;
  return overflow || (actual > counted && !free) ? actual - counted : null;
}

const isUnforeseen = (parts: Part[], r: Reservation, finding: Finding | null): boolean =>
  !r.overflow && parts.some((part) => beyondOf(part, r, finding) !== null);
