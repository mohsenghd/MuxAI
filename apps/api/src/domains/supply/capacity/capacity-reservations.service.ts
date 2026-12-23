// Supplier capacity held for one gateway attempt and closed exactly once.
//
//   reserve -> HELD -> settle  -> SETTLED
//                   -> release -> RELEASED     nothing reached the supplier
//                   -> sweeper -> RELEASED     expired, never dispatched
//                              -> RECONCILE    expired after dispatch; the hold counts as an estimate
//   RECONCILE -> settle, or an operator -> SETTLED or RELEASED, once: the result replaces the estimate
//
// Lock order: the reservation, then quota definitions by ID, then counters, then enforcement holds.
// Every transition is one transaction, so a crash leaves either the old state or the new one.
import { Inject, Injectable, Logger } from '@nestjs/common';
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
  Principal,
  ResolveCapacityReservation,
  SupplyFailureClass,
  UsageSource,
} from '@muxai/contracts';
import type {
  SupplyCapacityReservation,
  SupplyCapacityReservationHold,
  SupplyUsageEventKind,
} from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { AccountStateService } from './account-state.service.ts';
import { refusal } from './admission.ts';
import { inTransaction, isUniqueViolation, type Tx } from './database.ts';
import { EnforcementHoldsService, openHolds } from './enforcement-holds.service.ts';
import { markExhausted, type Demand, type Exhaustion } from './exhaustion.ts';
import {
  appliesTo,
  confidenceOf,
  count,
  hold,
  loadStates,
  lockDefinitions,
  uncount,
  unhold,
} from './quota-state.ts';
import {
  amountIn,
  mapQuantities,
  maximumOf,
  quantitiesOf,
  refusedOf,
  type Quantities,
} from './quota-units.ts';
import { countInFlight, lockCounters, poolLoad, readScopeStates } from './scope-state.ts';

/** Beyond the route's total timeout, so the sweeper never takes a request that still runs. */
const EXPIRY_MARGIN_MS = 60_000;
const SWEEP_BATCH = 100;

type Reservation = SupplyCapacityReservation & { holds: SupplyCapacityReservationHold[] };

/** What an attempt used, and how well that is known. */
interface Finding {
  quantities: Quantities;
  source: UsageSource;
  /** Taken from the estimate, which does not say which part of the input was cached. */
  fromEstimate: boolean;
  /** Nobody counted the attempt: this is the most it may have used. */
  upperBound?: boolean;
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
    const maximum = maximumOf(input.estimate);
    const scopes = await this.scopes.of(accountId);
    if (!scopes) {
      return { ok: false, reason: 'no_quota_defined', limitedBy: { kind: 'none' }, resetsAt: null };
    }
    if (input.dryRun) return this.admit(this.prisma.client, input, scopes, maximum);

    const earlier = await this.earlier(input, accountId);
    if (earlier) return earlier;
    try {
      return await inTransaction(this.prisma.client, (tx) =>
        this.admit(tx, input, scopes, maximum),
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
    });
    if (!found) return null;
    if (found.state !== 'HELD' || found.dispatchedAt !== null || found.accountId !== accountId) {
      throw AppError.conflict(
        'CAPACITY_ATTEMPT_REUSED',
        'This attempt already has a capacity reservation',
        { requestId, attempt },
      );
    }
    return { ok: true, reservationId: found.id, expiresAt: found.expiresAt.toISOString() };
  }

  private async admit(
    tx: Tx,
    input: CapacityReserveInput,
    scopes: CapacityScopes,
    maximum: Quantities,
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
    const demands = (await loadStates(tx, definitions, now)).map((state) => ({
      state,
      amount: amountIn(state.definition, maximum, modelId, true),
    }));
    const refused = refusal({
      scopes,
      contractual: isCapacitySupplyType(input.source.supplyType),
      holds: await openHolds(tx, scopes),
      scopeStates: await readScopeStates(tx, scopes),
      demands,
      pool,
      now,
    });
    if (refused) {
      return { ok: false, ...refused, resetsAt: refused.resetsAt?.toISOString() ?? null };
    }
    if (dryRun) return { ok: true, reservationId: 'dry-run', expiresAt: expiresAt.toISOString() };

    const holds: { definitionId: string; windowId: string; amount: bigint }[] = [];
    for (const { state, amount } of demands) {
      const windowId = await hold(tx, state, amount, now);
      holds.push({ definitionId: state.definition.id, windowId, amount });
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
    return { ok: true, reservationId: id, expiresAt: expiresAt.toISOString() };
  }

  /**
   * One statement decides against the sweeper, and against an enforcement hold, a suspended
   * agreement or an account taken out of service since the source was chosen: whatever an operator
   * stopped before this statement is not used after it. Groups count that the reservation ran in,
   * and groups that the account has joined since.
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
              AND (NOT a.routing_enabled OR a.state::text <> ALL(${MAY_SEND})))`;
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
        return { settlement: settlementOf(reservation) };
      }
      if (state === 'HELD' && !input.reachedProvider) {
        return { settlement: await this.free(tx, reservation, 'NOT_REACHED') };
      }
      const finding = input.reachedProvider ? findingOf(input, reservation) : null;
      const { closed, demands, now } =
        state === 'RECONCILE' || finding === null
          ? await this.replaceEstimate(tx, reservation, finding)
          : await this.close(tx, reservation, finding, input.failure ?? null);
      const exhaustion = finding
        ? await this.heedSupplier(tx, reservation, input, demands, now)
        : null;
      return {
        settlement: settlementOf(closed),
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
    const { demands, now } = await this.consume(tx, reservation, finding);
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
    return { closed, demands, now };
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
    { quantities, source, fromEstimate }: Finding,
  ) {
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
      amount: amountIn(state.definition, quantities, modelId, fromEstimate),
    }));
    for (const { state, amount } of demands) {
      const counted = await count(tx, state, amount, source, now);
      const key = { reservationId: reservation.id, definitionId: state.definition.id };
      const figures = {
        consumed: amount,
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
    return { demands, now };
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
    return settlementOf(
      await tx.supplyCapacityReservation.update({
        where: { id: reservation.id },
        data: { state: 'RELEASED', stateReason: reason, closedAt: this.clock.now() },
      }),
    );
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
    for (const state of await loadStates(tx, definitions, now)) {
      const { definition } = state;
      const held = reservation.holds.find((h) => h.definitionId === definition.id);
      if (!held?.countedWindowId || !held.countedAt || held.consumed === null) continue;
      const estimated = held.consumed;
      const actual = finding
        ? amountIn(definition, finding.quantities, reservation.modelId, finding.fromEstimate)
        : 0n;
      const source = finding?.source ?? 'MEASURED';
      demands.push({ state, amount: actual });
      if (actual === estimated) continue;

      const where = {
        reservationId_definitionId: {
          reservationId: reservation.id,
          definitionId: definition.id,
        },
      };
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
    const closed = await tx.supplyCapacityReservation.update({
      where: { id: reservation.id },
      data: {
        state: finding ? 'SETTLED' : 'RELEASED',
        stateReason: review ? 'RESOLVED_BY_OPERATOR' : 'SETTLED_LATE',
        usageSource: finding?.source ?? null,
        closedAt: now,
      },
    });
    return { closed, demands, now };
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
    await tx.$queryRaw`
      SELECT id FROM supply_capacity_reservations WHERE id = ${reservationId} FOR UPDATE`;
    const reservation = await tx.supplyCapacityReservation.findUnique({
      where: { id: reservationId },
      include: { holds: true },
    });
    if (!reservation) throw AppError.notFound('Capacity reservation not found');
    return reservation;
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
    return { quantities: quantitiesOf(usage), source: 'MEASURED', fromEstimate: false };
  }
  if (definitiveError) {
    return {
      quantities: refusedOf(estimateOf(reservation)),
      source: 'ESTIMATED',
      fromEstimate: true,
    };
  }
  // The gateway counts what was delivered when the answer ended on the supplier's side. When nobody
  // knows what the supplier went on to produce, it states no usage, and the whole hold counts.
  if (usage?.source === 'estimated') {
    return { quantities: quantitiesOf(usage), source: 'ESTIMATED', fromEstimate: true };
  }
  return wholeHold(reservation);
}

function settlementOf({ state, usageSource }: SupplyCapacityReservation): CapacitySettlement {
  return {
    state: state === 'RELEASED' ? 'RELEASED' : 'SETTLED',
    usageSource,
    confidence: usageSource === null ? null : confidenceOf(usageSource),
  };
}
