// Closing a reservation exactly once, for wallet and allowance funding alike.
//
// Lock order: the funding row (wallet or allowance meter), then the reservation row, then, where an
// operator states a cost, the capacity reservations of the request in ID order. Every state
// change of a reservation happens under both, in one transaction with the ledger legs or the
// meter. All closing postings of a reservation share one idempotency key, so the database itself
// rejects a second close even if the status check were wrong.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  AppError,
  AUDIT_PORT,
  BillingError,
  CLOCK,
  emptyUsage,
  formatNanoUsd,
  type AuditPort,
  GATEWAY_DISPATCH,
  SUPPLY_CAPACITY_PORT,
  type Clock,
  type GatewayDispatchPort,
  type NanoUsd,
  type NormalizedUsage,
  type Principal,
  type SettleInput,
  type SupplyCapacityPort,
  type Settlement,
  type UnitPrices,
} from '@muxai/contracts';
import { billableQuantities, customerCharge, grossMarginBps, grossProfit } from '@muxai/billing';
import type {
  AllowanceMeter,
  Prisma,
  Reservation,
  SupplyCapacityReservation,
  SupplyOverflowUsage,
  UsageAttempt,
  UsageOutcome,
  UsageRecord,
} from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { BudgetsService } from '../budgets/budgets.service.ts';
import { inTransaction, type Tx } from '../database.ts';
import { optionalPort } from '../gateway-ports.ts';
import { available, platform, reserved } from '../ledger/accounts.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { LedgerService, type Leg, type LockedWallets } from '../ledger/ledger.service.ts';
import { PricingService } from '../pricing/pricing.service.ts';
import { assess, type AttemptCost, type AttemptOverflow } from './assessment.ts';
import { assertWithinBound, isOpenOverflow, recoveredExposure } from './cost-bound.ts';

type Target = Reservation & { keyLimit: NanoUsd | null };
type ReservationWithUsage = Reservation & { usageRecord: UsageRecord | null };

/** The locked row that funds a reservation. */
type FundingSource =
  | { kind: 'wallet'; wallets: LockedWallets; keyLimit: NanoUsd | null }
  | { kind: 'meter'; meter: AllowanceMeter };

interface Locked {
  source: FundingSource;
  reservation: ReservationWithUsage;
}

/** What happened, reduced to what the records need. */
interface Finding {
  release: boolean;
  outcome: UsageOutcome;
  usage: NormalizedUsage;
  charge: NanoUsd;
  attempts: AttemptCost[];
  supplierCost: NanoUsd | null;
  knownSupplierCost: NanoUsd;
  reasons: string[];
  /** An operator said so: with nothing left to ask the record is resolved, not settled. */
  stated?: true;
}

interface Collected {
  charged: NanoUsd;
  writtenOff: NanoUsd;
  paid: NanoUsd;
  promo: NanoUsd;
}
const NOTHING_CHARGED: Collected = { charged: 0n, writtenOff: 0n, paid: 0n, promo: 0n };

export type HoldResolution = {
  supplierCost: NanoUsd | null;
  confirmAboveBound?: boolean;
  reason: string;
} & ({ action: 'release' } | { action: 'settle'; usage: NormalizedUsage });

export interface UsageResolution {
  supplierCost: NanoUsd;
  /** Books a cost above the worst case of an open overflow. */
  confirmAboveBound?: boolean;
  collectUncharged: boolean;
  reason: string;
}

export interface Resolved {
  charged: NanoUsd;
  released: NanoUsd;
  usageRecordId: string | null;
  reconciliation: 'none' | 'pending';
}

/** What the audit log says about a stated cost that closed an open overflow. */
interface ClosedOverflow {
  /** Confirmed above the worst case. */
  aboveBound?: true;
  /** Capacity reservations with nothing open or metered on a cap of the engine. */
  prepaidReservations?: string[];
}

const OUTCOME = { completed: 'COMPLETED', partial: 'PARTIAL', failed: 'FAILED' } as const;
const SOURCE = { provider: 'PROVIDER', estimated: 'ESTIMATED', unknown: 'UNKNOWN' } as const;
const SWEEP_BATCH = 200;

@Injectable()
export class ReservationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly budgets: BudgetsService,
    private readonly pricing: PricingService,
    private readonly moduleRef: ModuleRef,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ settle and release

  async settle(input: SettleInput): Promise<Settlement> {
    const target = await this.find(input.reservationId);
    const prices = await this.pricing.pricesOf(target);
    const { action, ...assessment } = assess(input, prices);
    const finding: Finding = {
      ...assessment,
      release: action === 'release',
      outcome: OUTCOME[input.outcome],
    };

    return inTransaction(this.prisma.client, async (tx) => {
      const { source, reservation } = await this.lock(tx, target);
      if (reservation.usageRecord) return storedSettlement(reservation, reservation.usageRecord);

      const now = this.clock.now();
      if (reservation.status === 'RELEASED') {
        // The hold is already gone, so nothing can be charged here. The usage is recorded and
        // flagged for an operator instead of being lost.
        const late = finding.release
          ? finding
          : { ...finding, reasons: [...finding.reasons, 'SETTLED_AFTER_RELEASE'] };
        return storedSettlement(
          reservation,
          await this.writeUsage(tx, reservation, late, NOTHING_CHARGED, now),
        );
      }
      // HELD, or RECONCILE without a usage record: the sweeper parked an expired hold and the
      // real usage arrived afterwards.
      if (action === 'hold') {
        const parked = await tx.reservation.update({
          where: { id: reservation.id },
          data: { status: 'RECONCILE', statusReason: finding.reasons.join(',') },
          include: { usageRecord: true },
        });
        return storedSettlement(
          parked,
          await this.writeUsage(tx, parked, finding, NOTHING_CHARGED, now),
        );
      }
      const { closed, collected } = await this.close(tx, source, reservation, finding, now);
      return storedSettlement(closed, await this.writeUsage(tx, closed, finding, collected, now));
    });
  }

  async release(reservationId: string, reason: string): Promise<void> {
    const target = await this.find(reservationId);
    await inTransaction(this.prisma.client, async (tx) => {
      const { source, reservation } = await this.lock(tx, target);
      if (reservation.status !== 'HELD') return;
      const nothing = { charge: 0n, release: true };
      await this.close(tx, source, reservation, nothing, this.clock.now(), reason);
    });
  }

  // ------------------------------------------------------------------ reconciliation

  /**
   * Job: give back holds whose request was never sent to a supplier, and park the others. Parked
   * money stays held until the settlement arrives or an operator decides.
   */
  async sweepExpired(): Promise<{ unsent: number; parked: number }> {
    const result = { unsent: 0, parked: 0 };
    const dispatches = optionalPort<GatewayDispatchPort>(this.moduleRef, GATEWAY_DISPATCH);
    for (;;) {
      const now = this.clock.now();
      const expired = await this.prisma.client.reservation.findMany({
        where: { status: 'HELD', expiresAt: { lte: now } },
        orderBy: { expiresAt: 'asc' },
        take: SWEEP_BATCH,
      });
      const undispatched = await dispatches?.claimUndispatched(expired.map((r) => r.requestId));
      for (const target of expired) {
        if (undispatched?.has(target.requestId)) {
          await this.release(target.id, 'UNDISPATCHED');
          result.unsent += 1;
          continue;
        }
        await inTransaction(this.prisma.client, async (tx) => {
          const { reservation } = await this.lock(tx, { ...target, keyLimit: null });
          if (reservation.status !== 'HELD') return;
          await tx.reservation.update({
            where: { id: reservation.id },
            data: { status: 'RECONCILE', statusReason: 'EXPIRED_HOLD' },
          });
          result.parked += 1;
        });
      }
      if (expired.length < SWEEP_BATCH) return result;
    }
  }

  /** Operator decision on a parked hold: charge stated usage, or give the hold back. */
  async resolveHold(
    operator: Principal,
    reservationId: string,
    decision: HoldResolution,
  ): Promise<Resolved> {
    const target = await this.find(reservationId);
    const prices = await this.pricing.pricesOf(target);
    const charge = decision.action === 'settle' ? customerCharge(decision.usage, prices) : 0n;

    return inTransaction(this.prisma.client, async (tx) => {
      const { source, reservation } = await this.lock(tx, target);
      if (reservation.status !== 'RECONCILE') throw alreadyResolved();
      const now = this.clock.now();
      const release = decision.action === 'release';
      const { closed, collected } = await this.close(
        tx,
        source,
        reservation,
        { charge, release },
        now,
        release ? 'OPERATOR_RELEASED' : null,
      );
      const previous = reservation.usageRecord;
      const supplierCost = decision.supplierCost ?? previous?.supplierCost ?? null;
      const { attempts: lost, waiting } = previous
        ? { attempts: [], waiting: false }
        : await this.lostOverflows(tx, reservation.requestId, supplierCost !== null);
      // A released request charges nothing, but its supplier can: that cost needs a record.
      const costs = waiting || (supplierCost ?? 0n) > 0n || lost.some(({ final }) => !final);
      let record = previous;
      if (previous || !release || costs) {
        record = await this.writeUsage(
          tx,
          closed,
          {
            release,
            outcome: previous?.outcome ?? (release ? 'FAILED' : 'COMPLETED'),
            usage: decision.action === 'settle' ? decision.usage : emptyUsage('unknown'),
            charge,
            attempts: lost.map(({ cost }) => cost),
            supplierCost,
            knownSupplierCost: supplierCost ?? previous?.knownSupplierCost ?? 0n,
            reasons: [
              ...(supplierCost === null ? ['SUPPLIER_COST_UNKNOWN'] : []),
              ...(supplierCost === null && lost.length > 0 ? ['OVERAGE_SPLIT_UNKNOWN'] : []),
            ],
            stated: true,
          },
          collected,
          now,
          previous,
        );
      }
      const overflow =
        record !== null && supplierCost !== null
          ? await this.closeOverflow(tx, operator, record.id, { ...decision, supplierCost })
          : {};
      await this.auditResolution(tx, operator, closed, 'reconciliation.hold_resolved', {
        action: decision.action,
        charged: collected.charged.toString(),
        writtenOff: collected.writtenOff.toString(),
        supplierCost: supplierCost?.toString() ?? null,
        ...overflow,
        reason: decision.reason,
      });
      return {
        charged: collected.charged,
        released: closed.released ?? 0n,
        usageRecordId: record?.id ?? null,
        reconciliation: record?.reconciliation === 'PENDING' ? 'pending' : 'none',
      };
    });
  }

  /** Operator decision on a closed request with open questions: cost, or usage never charged. */
  async resolveUsage(
    operator: Principal,
    usageRecordId: string,
    decision: UsageResolution,
  ): Promise<Resolved> {
    const found = await this.prisma.client.usageRecord.findUnique({
      where: { id: usageRecordId },
      include: { reservation: true },
    });
    if (!found) throw AppError.notFound('Usage record not found');
    const target = await this.withKeyLimit(found.reservation);

    return inTransaction(this.prisma.client, async (tx) => {
      const { source, reservation } = await this.lock(tx, target);
      const record = reservation.usageRecord;
      if (!record || record.reconciliation !== 'PENDING' || reservation.status === 'RECONCILE') {
        throw alreadyResolved();
      }
      const now = this.clock.now();
      const open = record.computedCharge - record.charged - record.writtenOff;
      let collected = NOTHING_CHARGED;
      if (decision.collectUncharged && open > 0n) {
        if (source.kind !== 'wallet') {
          throw AppError.badRequest(
            'VALIDATION_ERROR',
            'Subscription usage cannot be collected from the wallet',
          );
        }
        collected = await this.collect(
          tx,
          source.wallets,
          reservation,
          0n,
          open,
          now,
          `usage:${record.id}:collect`,
        );
        await this.budgets.close(
          tx,
          reservation,
          NOT_HELD,
          collected.charged,
          source.keyLimit,
          now,
        );
        await tx.reservation.update({
          where: { id: reservation.id },
          data: { charged: (reservation.charged ?? 0n) + collected.charged },
        });
      }
      const charged = record.charged + collected.charged;
      const updated = await tx.usageRecord.update({
        where: { id: record.id },
        data: {
          charged,
          writtenOff: record.writtenOff + collected.writtenOff,
          chargedPaid: record.chargedPaid + collected.paid,
          chargedPromo: record.chargedPromo + collected.promo,
          ...costColumns(record.funding, charged, decision.supplierCost),
          knownSupplierCost: decision.supplierCost,
          reconciliation: 'RESOLVED',
        },
      });
      const overflow = await this.closeOverflow(tx, operator, record.id, decision);
      await this.auditResolution(tx, operator, reservation, 'reconciliation.usage_resolved', {
        collected: collected.charged.toString(),
        writtenOff: collected.writtenOff.toString(),
        supplierCost: decision.supplierCost.toString(),
        ...overflow,
        reason: decision.reason,
      });
      return {
        charged: updated.charged,
        released: reservation.released ?? 0n,
        usageRecordId: updated.id,
        reconciliation: 'none',
      };
    });
  }

  /**
   * The stated cost of a request answers what its open overflow cost. The known attempts keep theirs;
   * the rest belongs to the open attempt that served, or failed last, as in every report. Another open
   * attempt keeps what the capacity engine metered for it, if it did. The engine hears the same figure
   * in this transaction, so its cap and these books cannot differ.
   *
   * An attempt the engine closed inside the bundle is a last resort for attributing an invoice:
   * a still-open metered attempt has priority. If only prepaid attempts remain, a positive
   * statement corrects the engine too. A zero leaves its original decision alone.
   *
   * While a capacity reservation waits for reconciliation no cost is taken: its closing can still open
   * the cost on a cap, and a figure that is in the books by then would be missing there.
   */
  private async closeOverflow(
    tx: Tx,
    operator: Principal,
    usageRecordId: string,
    {
      supplierCost,
      reason,
      confirmAboveBound = false,
    }: Pick<UsageResolution, 'supplierCost' | 'reason' | 'confirmAboveBound'>,
  ): Promise<ClosedOverflow> {
    const recorded = () =>
      tx.usageAttempt.findMany({ where: { usageRecordId }, orderBy: { position: 'desc' } });
    let attempts = await recorded();
    if (attempts.length === 0) {
      const { requestId } = await tx.usageRecord.findUniqueOrThrow({
        where: { id: usageRecordId },
        select: { requestId: true },
      });
      const { attempts: lost } = await this.lostOverflows(tx, requestId, true);
      await tx.usageAttempt.createMany({
        data: attemptRows(lost.map(({ cost }) => cost)).map((row) => ({ ...row, usageRecordId })),
      });
      attempts = await recorded();
    }
    const open = attempts.filter(isOpenOverflow);
    if (open.length === 0) return {};
    const { metered, prepaid } = await this.sideOfEngine(tx, open);
    const aboveBound = assertWithinBound(attempts, supplierCost, confirmAboveBound);
    const known = attempts.reduce((sum, attempt) => sum + (attempt.supplierCost ?? 0n), 0n);
    const uncosted = attempts.filter(
      (attempt) => attempt.supplierCost === null && !prepaid.has(attempt.id),
    );
    const candidates = uncosted.length ? uncosted : open;
    const holder = candidates.find(({ result }) => result === 'success') ?? candidates[0];
    const rest = supplierCost > known ? supplierCost - known : 0n;
    let left = rest;
    const costs = new Map<string, NanoUsd>();
    for (const { id } of open) {
      if (id === holder?.id) continue;
      if (prepaid.has(id)) {
        costs.set(id, 0n);
        continue;
      }
      const own = metered.get(id) ?? 0n;
      const cost = own < left ? own : left;
      costs.set(id, cost);
      left -= cost;
    }
    // Always present where an account is in service; without it the cap would stay wrong unnoticed.
    const engine = optionalPort<SupplyCapacityPort>(this.moduleRef, SUPPLY_CAPACITY_PORT);
    const operatorUserId = 'userId' in operator ? operator.userId : null;
    for (const attempt of open) {
      const cost = costs.get(attempt.id) ?? left;
      await tx.usageAttempt.update({
        where: { id: attempt.id },
        data: { overflowResolvedCost: cost },
      });
      if (!attempt.capacityReservationId || (cost === 0n && prepaid.has(attempt.id))) continue;
      prepaid.delete(attempt.id);
      if (!engine || !operatorUserId) {
        throw new AppError(503, 'supply_port_unavailable', 'The capacity engine is not available', {
          port: 'capacity',
        });
      }
      const { capacityReservationId: reservationId } = attempt;
      try {
        await engine.resolveOverflow(
          { reservationId, cost, operatorUserId, reason },
          { transaction: tx },
        );
      } catch (error) {
        throw notResolvable(error, open, metered, known);
      }
    }
    return {
      ...(aboveBound ? { aboveBound } : {}),
      ...(prepaid.size > 0 ? { prepaidReservations: [...prepaid.values()] } : {}),
    };
  }

  /**
   * Attempts that billing never heard of, because the process died first: the capacity engine has
   * their overflow, and only the ID of the request connects the two. They become attempts here, so
   * that a stated cost reaches the account and its cap. How they divide billing cannot know.
   * `final` = the engine measured the request as all prepaid, so nothing is left to ask.
   */
  private async lostOverflows(
    tx: Tx,
    requestId: string,
    statingCost: boolean,
  ): Promise<{ attempts: { cost: AttemptCost; final: boolean }[]; waiting: boolean }> {
    await tx.$queryRaw`
      SELECT id FROM supply_capacity_reservations WHERE request_id = ${requestId}
      ORDER BY id FOR UPDATE`;
    const rows = await tx.supplyCapacityReservation.findMany({
      where: { requestId, dispatchedAt: { not: null } },
      include: {
        overflow: true,
        holds: { where: { overflowConsumed: { gt: 0n } }, select: { definitionId: true }, take: 1 },
      },
      orderBy: { attempt: 'asc' },
    });
    // A killed process may have left no usage attempt and no priced overflow. Billing's sweep
    // can park the wallet first. Don't commit a cost until the capacity sweep and review finish.
    if (statingCost) {
      const undecided = rows.filter(({ state }) => state === 'RECONCILE');
      if (undecided.length) throw waitingForCapacity(undecided.map(({ id }) => id));
      if (rows.some(({ state }) => state === 'HELD')) throw notSettledYet();
    }
    // Returning the customer's money does not settle the supplier. When an unpriced attempt
    // is still in flight, leave a pending usage record and recover the complete set on review.
    if (
      rows.some(({ state, overflow }) => !overflow && (state === 'HELD' || state === 'RECONCILE'))
    ) {
      return { attempts: [], waiting: true };
    }
    const attempts = rows.flatMap(({ overflow, holds, ...reservation }) =>
      overflow || holds.length > 0
        ? [
            {
              cost: lostAttempt(reservation, overflow, this.clock.now()),
              final: reservation.state === 'SETTLED' && overflow?.split === 'NONE',
            },
          ]
        : [],
    );
    return { attempts, waiting: false };
  }

  /**
   * What the capacity engine knows of these attempts: `metered` = the cost it booked against its cap,
   * `prepaid` = the reservations it closed as all prepaid, or admitted as unable to overflow: no cap
   * waits for their cost. An attempt in neither is open there or not settled yet. Refuses while one
   * waits for reconciliation, or runs without an overflow of which the engine could say so itself.
   * Locked, so that a late result waits and then finds the decision. Read only: the tables are its own.
   */
  private async sideOfEngine(
    tx: Tx,
    attempts: readonly UsageAttempt[],
  ): Promise<{ metered: Map<string, NanoUsd>; prepaid: Map<string, string> }> {
    const metered = new Map<string, NanoUsd>();
    const prepaid = new Map<string, string>();
    const reservationIds = attempts.flatMap((a) => a.capacityReservationId ?? []);
    // A statement of its own: one that waits for the lock would read the split from before the wait.
    await tx.$queryRaw`
      SELECT id FROM supply_capacity_reservations WHERE id = ANY(${reservationIds})
      ORDER BY id FOR UPDATE`;
    const rows = await tx.$queryRaw<
      {
        reservationId: string;
        state: string;
        overflow: boolean;
        split: string | null;
        cost: bigint | null;
      }[]
    >`
      SELECT r.id AS "reservationId", r.state::text AS state,
             o.reservation_id IS NOT NULL AS overflow, o.split::text AS split, o.cost
      FROM supply_capacity_reservations r
      LEFT JOIN supply_overflow_usages o ON o.reservation_id = r.id
      WHERE r.id = ANY(${reservationIds})
      ORDER BY r.id`;
    const undecided = rows.filter(({ state }) => state === 'RECONCILE');
    if (undecided.length > 0)
      throw waitingForCapacity(undecided.map(({ reservationId }) => reservationId));
    if (rows.some(({ state, overflow }) => state === 'HELD' && !overflow)) throw notSettledYet();
    const byReservation = new Map(rows.map((row) => [row.reservationId, row]));
    for (const { id, capacityReservationId } of attempts) {
      if (!capacityReservationId) continue;
      const row = byReservation.get(capacityReservationId);
      if (!row?.overflow || row.split === 'NONE') prepaid.set(id, capacityReservationId);
      else if (row.cost !== null) metered.set(id, row.cost);
    }
    return { metered, prepaid };
  }

  private auditResolution(
    tx: Tx,
    principal: Principal,
    reservation: Reservation,
    action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: reservation.workspaceId,
        action,
        targetType: 'reservation',
        targetId: reservation.id,
        metadata: { requestId: reservation.requestId, ...metadata },
      },
      { transaction: tx },
    );
  }

  // ------------------------------------------------------------------ closing

  private async close(
    tx: Tx,
    source: FundingSource,
    reservation: Reservation,
    { charge, release }: Pick<Finding, 'charge' | 'release'>,
    now: Date,
    reason: string | null = release ? 'REQUEST_FAILED' : null,
  ): Promise<{ closed: ReservationWithUsage; collected: Collected }> {
    const held = reservation.amount;
    let collected: Collected;
    if (source.kind === 'wallet') {
      const key = `reservation:${reservation.id}:close`;
      const type = release ? 'RELEASE' : 'SETTLE';
      collected = await this.collect(tx, source.wallets, reservation, held, charge, now, key, type);
      await this.budgets.close(
        tx,
        reservation,
        reservation,
        collected.charged,
        source.keyLimit,
        now,
      );
    } else {
      // The included allowance is the only funding here. What exceeds it is absorbed, never
      // taken from the wallet.
      const { meter } = source;
      const free = meter.limitAmount - meter.consumed - meter.reserved + held;
      const charged = charge < free ? charge : free;
      await tx.allowanceMeter.update({
        where: { id: meter.id },
        data: { reserved: meter.reserved - held, consumed: meter.consumed + charged },
      });
      collected = { charged, writtenOff: charge - charged, paid: 0n, promo: 0n };
    }
    const closed = await tx.reservation.update({
      where: { id: reservation.id },
      data: {
        status: release ? 'RELEASED' : 'SETTLED',
        statusReason: reason,
        charged: collected.charged,
        released: collected.charged < held ? held - collected.charged : 0n,
        closedAt: now,
      },
      include: { usageRecord: true },
    });
    return { closed, collected };
  }

  /** Move wallet money for a charge: first from the hold, then from available credit. */
  private async collect(
    tx: Tx,
    wallets: LockedWallets,
    reservation: Reservation,
    held: NanoUsd,
    charge: NanoUsd,
    now: Date,
    idempotencyKey: string,
    type: 'SETTLE' | 'RELEASE' = 'SETTLE',
  ): Promise<Collected> {
    const { workspaceId } = reservation;
    const balance = wallets.get(workspaceId)?.available ?? 0n;
    const fromReserved = charge < held ? charge : held;
    const excess = charge - fromReserved;
    const fromAvailable = excess < balance ? excess : balance;
    const writtenOff = excess - fromAvailable;
    const revenue = platform('REVENUE_USAGE');
    const legs: Leg[] = [
      { from: reserved(workspaceId), to: revenue, amount: fromReserved },
      { from: reserved(workspaceId), to: available(workspaceId), amount: held - fromReserved },
      { from: available(workspaceId), to: revenue, amount: fromAvailable },
      { from: platform('WRITE_OFF'), to: revenue, amount: writtenOff },
    ].filter((leg) => leg.amount > 0n);
    if (legs.length > 0) {
      await this.ledger.post(tx, wallets, {
        type,
        workspaceId,
        idempotencyKey,
        legs,
        at: now,
        relatedRequestId: reservation.requestId,
        actorUserId: reservation.userId,
        actorApiKeyId: reservation.apiKeyId,
      });
    }
    const charged = fromReserved + fromAvailable;
    return { charged, writtenOff, ...(await this.credits.consumeLots(tx, workspaceId, charged)) };
  }

  private writeUsage(
    tx: Tx,
    reservation: Reservation,
    finding: Finding,
    collected: Collected,
    now: Date,
    previous: UsageRecord | null = null,
  ): Promise<UsageRecord> {
    const { usage } = finding;
    const reasons = [...finding.reasons, ...(collected.writtenOff > 0n ? ['WRITTEN_OFF'] : [])];
    const figures = {
      outcome: finding.outcome,
      usageSource: SOURCE[usage.source],
      ...billableQuantities(usage),
      reasoningTokens: BigInt(usage.reasoningTokens),
      computedCharge: finding.charge,
      charged: collected.charged,
      writtenOff: collected.writtenOff,
      chargedPaid: collected.paid,
      chargedPromo: collected.promo,
      knownSupplierCost: finding.knownSupplierCost,
      ...costColumns(reservation.funding, collected.charged, finding.supplierCost),
      reconciliationReasons: reasons,
    };
    if (previous) {
      return tx.usageRecord.update({
        where: { id: previous.id },
        data: { ...figures, reconciliation: reasons.length > 0 ? 'PENDING' : 'RESOLVED' },
      });
    }
    return tx.usageRecord.create({
      data: {
        ...figures,
        reservationId: reservation.id,
        requestId: reservation.requestId,
        workspaceId: reservation.workspaceId,
        userId: reservation.userId,
        apiKeyId: reservation.apiKeyId,
        modelId: reservation.modelId,
        funding: reservation.funding,
        surface: reservation.surface,
        priceVersionId: reservation.priceVersionId,
        discountBps: reservation.discountBps,
        reconciliation: reasons.length > 0 ? 'PENDING' : finding.stated ? 'RESOLVED' : 'NONE',
        createdAt: now,
        attempts: { create: attemptRows(finding.attempts) },
      },
    });
  }

  // ------------------------------------------------------------------ locking

  private async find(reservationId: string): Promise<Target> {
    const reservation = await this.prisma.client.reservation.findUnique({
      where: { id: reservationId },
    });
    if (!reservation) throw new BillingError('RESERVATION_NOT_FOUND', 'Reservation not found');
    return this.withKeyLimit(reservation);
  }

  /** Read before the transaction: the limit lives in another domain. Only alerts depend on it. */
  private async withKeyLimit(reservation: Reservation): Promise<Target> {
    const wallet = reservation.funding === 'WALLET';
    return {
      ...reservation,
      keyLimit: wallet ? await this.budgets.keyLimitForAlerts(reservation) : null,
    };
  }

  private async lock(tx: Tx, target: Target): Promise<Locked> {
    let source: FundingSource;
    if (target.allowanceMeterId) {
      source = { kind: 'meter', meter: await lockMeter(tx, target.allowanceMeterId) };
    } else {
      source = {
        kind: 'wallet',
        keyLimit: target.keyLimit,
        wallets: (await this.ledger.lockWallet(tx, target.workspaceId)).wallets,
      };
    }
    await tx.$queryRaw`SELECT id FROM reservations WHERE id = ${target.id} FOR UPDATE`;
    const reservation = await tx.reservation.findUniqueOrThrow({
      where: { id: target.id },
      include: { usageRecord: true },
    });
    return { source, reservation };
  }
}

export async function lockMeter(tx: Tx, meterId: string): Promise<AllowanceMeter> {
  await tx.$queryRaw`SELECT id FROM allowance_meters WHERE id = ${meterId} FOR UPDATE`;
  return tx.allowanceMeter.findUniqueOrThrow({ where: { id: meterId } });
}

const NOT_HELD = { budgetIds: [], amount: 0n };

function alreadyResolved(): AppError {
  return AppError.conflict('ALREADY_RESOLVED', 'There is nothing to resolve in the current state');
}

function storedSettlement(reservation: Reservation, record: UsageRecord): Settlement {
  return {
    charged: reservation.charged ?? 0n,
    released: reservation.released ?? 0n,
    usageRecordId: record.id,
    reconciliation: record.reconciliation === 'PENDING' ? 'pending' : 'none',
  };
}

/** Subscription usage adds cost but no revenue of its own, so it has no margin per request. */
function costColumns(
  funding: Reservation['funding'],
  charged: NanoUsd,
  supplierCost: NanoUsd | null,
) {
  const known = funding === 'WALLET' ? supplierCost : null;
  return {
    supplierCost,
    grossProfit: known === null ? null : grossProfit(charged, known),
    grossMarginBps: known === null ? null : clampToInt32(grossMarginBps(charged, known)),
  };
}

const attemptRows = (attempts: readonly AttemptCost[]) =>
  attempts.map(({ attempt, cost, allocated, overflow }, position) => ({
    position,
    routeId: attempt.routeId,
    providerId: attempt.providerId,
    upstreamModel: attempt.upstreamModel,
    result: attempt.result,
    reachedProvider: attempt.reachedProvider,
    costVersionId: attempt.costVersionId,
    ...(attempt.landedUnitCosts ? { landedUnitCosts: pricesToJson(attempt.landedUnitCosts) } : {}),
    ...(attempt.usage ? { usage: { ...attempt.usage } } : {}),
    supplierCost: cost,
    supplyAccountId: attempt.supplyAccountId ?? null,
    costBasis: attempt.costBasis ?? 'METERED',
    allocatedCost: allocated,
    costRateId: attempt.costRateId ?? null,
    capacityReservationId: attempt.capacityReservationId ?? null,
    ...overflowColumns(overflow),
  }));

/** Sent, and never answered as far as billing knows. The worst case is what the engine has of it. */
function lostAttempt(
  { id, routeId, providerId, modelId, accountId }: SupplyCapacityReservation,
  overflow: SupplyOverflowUsage | null,
  now: Date,
): AttemptCost {
  return {
    attempt: {
      routeId,
      providerId,
      upstreamModel: modelId,
      startedAt: now.toISOString(),
      firstByteMs: null,
      totalMs: 0,
      result: 'aborted',
      reachedProvider: true,
      usage: null,
      landedUnitCosts: null,
      costVersionId: null,
      supplyAccountId: accountId,
      costBasis: 'FIXED_CAPACITY',
      costRateId: overflow?.costRateId ?? null,
      capacityReservationId: id,
    },
    cost: null,
    allocated: null,
    overflow: {
      split: 'UNKNOWN',
      unitCosts:
        overflow && overflow.costRateId !== 'invoice-only'
          ? pricesFromJson(overflow.unitCosts)
          : null,
      exposure: overflow ? recoveredExposure(overflow) : 0n,
    },
  };
}

const pricesFromJson = (stored: Prisma.JsonValue): UnitPrices =>
  Object.fromEntries(
    Object.entries(stored as Record<string, string>).map(([name, price]) => [name, BigInt(price)]),
  ) as unknown as UnitPrices;

function pricesToJson(prices: UnitPrices): Prisma.InputJsonObject {
  return Object.fromEntries(
    Object.entries(prices).map(([dimension, price]) => [dimension, String(price)]),
  );
}

function overflowColumns(overflow: AttemptOverflow | null) {
  if (!overflow) return {};
  if (overflow.split === 'NONE') return { overflowSplit: overflow.split };
  const { split, unitCosts } = overflow;
  return {
    overflowSplit: split,
    ...(unitCosts ? { overflowUnitCosts: pricesToJson(unitCosts) } : {}),
    ...(split === 'KNOWN'
      ? { overflowUsage: { ...overflow.usage }, overflowCost: overflow.cost }
      : { overflowExposure: overflow.exposure }),
  };
}

/** A tiny charge against a large cost has an extreme negative ratio; the column is INTEGER. */
function clampToInt32(bps: bigint | null): number | null {
  if (bps === null) return null;
  const min = -2_147_483_648n;
  return Number(bps < min ? min : bps); // non-money: basis points
}

/**
 * The engine takes no cost for this overflow: its settlement has not arrived yet (`split` HELD), or
 * its figure was corrected before and stands. The operator is told the total that agrees with it.
 */
function notResolvable(
  error: unknown,
  open: readonly UsageAttempt[],
  metered: ReadonlyMap<string, NanoUsd>,
  known: NanoUsd,
): unknown {
  if (!(error instanceof AppError) || error.code !== 'OVERFLOW_NOT_OPEN') return error;
  const complete = open.every(({ id }) => metered.has(id));
  const total = open.reduce((sum, { id }) => sum + (metered.get(id) ?? 0n), known);
  if (!complete) return notSettledYet(error.details);
  return AppError.conflict(
    'OVERFLOW_NOT_OPEN',
    'The capacity engine holds a corrected cost for this request that no longer changes',
    { ...error.details, supplierCost: formatNanoUsd(total) },
  );
}

const waitingForCapacity = (reservationIds: string[]) =>
  AppError.conflict(
    'CAPACITY_IN_RECONCILE',
    'The capacity reservation of this request waits for reconciliation: resolve it first',
    { reservationIds },
  );

const notSettledYet = (details: Record<string, unknown> = { split: 'HELD' }): AppError =>
  AppError.conflict(
    'OVERFLOW_NOT_OPEN',
    'The capacity engine has not settled this request yet: try again later',
    { ...details, supplierCost: null },
  );
