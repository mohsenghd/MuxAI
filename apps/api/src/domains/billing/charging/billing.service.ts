// BillingPort: reserve -> execute -> settle exactly once -> release the remainder.
//
// Lock order is always wallet row, then reservation row. Every state change of a reservation
// happens under its wallet's lock, in the same transaction as the ledger legs. All closing
// postings of a reservation share one idempotency key, so the database itself rejects a second
// close even if the status check were wrong.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  BillingError,
  CLOCK,
  DIRECTORY_PORT,
  principalActor,
  type Authorization,
  type AuthorizeInput,
  type BillingPort,
  type Clock,
  type DirectoryPort,
  type NanoUsd,
  type SettleInput,
  type Settlement,
  type UnitPrices,
} from '@muxai/contracts';
import {
  billableQuantities,
  grossMarginBps,
  grossProfit,
  maximumAuthorizedCost,
  maxLandedUnitCosts,
  unpricedEstimateDimensions,
} from '@muxai/billing';
import type { Prisma, Reservation, UsageRecord } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction, isUniqueViolation, type Tx } from '../database.ts';
import { available, platform, reserved } from '../ledger/accounts.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { LedgerService, type Leg, type LockedWallets } from '../ledger/ledger.service.ts';
import { PricingService, type ResolvedPrice } from '../pricing/pricing.service.ts';
import { BillingSettingsService } from '../settings.service.ts';
import { assess, type Assessment } from './assessment.ts';

type ReservationWithUsage = Reservation & { usageRecord: UsageRecord | null };

const closeKey = (reservationId: string) => `reservation:${reservationId}:close`;

const OUTCOME = { completed: 'COMPLETED', partial: 'PARTIAL', failed: 'FAILED' } as const;
const SOURCE = { provider: 'PROVIDER', estimated: 'ESTIMATED', unknown: 'UNKNOWN' } as const;

@Injectable()
export class BillingService implements BillingPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly pricing: PricingService,
    private readonly settings: BillingSettingsService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ authorize

  async authorize(input: AuthorizeInput): Promise<Authorization> {
    if (input.funding === 'subscription') {
      // Never falls back to the wallet. Wave 2 delegates to EntitlementPort here.
      throw new BillingError('NO_ACTIVE_SUBSCRIPTION', 'No active subscription for this user');
    }
    const { workspaceId } = input.principal;
    const workspace = await this.directory.getWorkspace(workspaceId);
    if (!workspace) throw AppError.notFound('Workspace not found');
    if (workspace.status !== 'ACTIVE') {
      throw new BillingError('WORKSPACE_SUSPENDED', 'The workspace is suspended');
    }

    const { price, maximum } = await this.quote(input);
    const settings = await this.settings.get();
    const targetMarginBps = price.targetMarginBps ?? settings.defaultTargetMarginBps;
    const actor = principalActor(input.principal);
    const now = this.clock.now();

    try {
      return await inTransaction(this.prisma.client, async (tx) => {
        const { wallets, wallet } = await this.ledger.lockWallet(tx, workspaceId);
        const existing = await tx.reservation.findUnique({ where: { requestId: input.requestId } });
        if (existing) return this.repeatedAuthorization(existing, input);

        if (wallet.available < maximum) {
          throw new BillingError(
            'INSUFFICIENT_CREDIT',
            'Insufficient credit in the workspace wallet',
          );
        }
        const reservation = await tx.reservation.create({
          data: {
            requestId: input.requestId,
            workspaceId,
            userId: actor.userId,
            apiKeyId: actor.apiKeyId,
            modelId: input.modelId,
            surface: input.surface ?? (input.principal.kind === 'api_key' ? 'api' : 'studio_chat'),
            funding: 'WALLET',
            status: 'HELD',
            amount: maximum,
            priceVersionId: price.priceVersionId,
            targetMarginBps,
            estimate: { ...input.estimate },
            expiresAt: new Date(now.getTime() + settings.reservationTtlSeconds * 1000),
            createdAt: now,
          },
        });
        if (maximum > 0n) {
          await this.ledger.post(tx, wallets, {
            type: 'RESERVE',
            workspaceId,
            idempotencyKey: `reservation:${reservation.id}:open`,
            legs: [{ from: available(workspaceId), to: reserved(workspaceId), amount: maximum }],
            at: now,
            relatedRequestId: input.requestId,
            actorUserId: actor.userId,
            actorApiKeyId: actor.apiKeyId,
          });
        }
        return this.toAuthorization(reservation, price.unitPrices);
      });
    } catch (error) {
      // Two workspaces racing on one request ID do not share a wallet lock.
      if (isUniqueViolation(error)) throw this.requestIdConflict();
      throw error;
    }
  }

  async estimateCost(input: Omit<AuthorizeInput, 'requestId'>): Promise<NanoUsd> {
    return (await this.quote(input)).maximum;
  }

  private async quote(
    input: Omit<AuthorizeInput, 'requestId'>,
  ): Promise<{ price: ResolvedPrice; maximum: NanoUsd }> {
    const { modelId, principal, estimate } = input;
    const price = (await this.pricing.resolve(principal.workspaceId, [modelId])).get(modelId);
    if (!price) throw new BillingError('MODEL_NOT_PRICED', 'This model has no price', { modelId });
    const unpriced = unpricedEstimateDimensions(estimate, price.unitPrices);
    if (unpriced.length > 0) {
      throw new BillingError(
        'MODEL_NOT_PRICED',
        'This model has no price for the requested usage',
        {
          modelId,
          dimensions: unpriced,
        },
      );
    }
    return { price, maximum: maximumAuthorizedCost(estimate, price.unitPrices) };
  }

  /**
   * A repeat of the same request returns the open hold. A finished request is refused: handing
   * out its closed reservation would let the caller execute again without paying.
   */
  private async repeatedAuthorization(
    existing: Reservation,
    input: AuthorizeInput,
  ): Promise<Authorization> {
    const actor = principalActor(input.principal);
    if (
      existing.workspaceId !== input.principal.workspaceId ||
      existing.modelId !== input.modelId ||
      existing.userId !== actor.userId ||
      existing.apiKeyId !== actor.apiKeyId ||
      existing.status !== 'HELD'
    ) {
      throw this.requestIdConflict();
    }
    const prices = await this.pricing.getVersionPrices(existing.priceVersionId, existing.modelId);
    return this.toAuthorization(existing, prices);
  }

  private requestIdConflict(): AppError {
    return AppError.conflict('REQUEST_ID_CONFLICT', 'This request ID has already been used');
  }

  private toAuthorization(reservation: Reservation, unitPrices: UnitPrices): Authorization {
    return {
      reservationId: reservation.id,
      reserved: reservation.amount,
      priceVersionId: reservation.priceVersionId,
      unitPrices,
      maxLandedUnitCosts: maxLandedUnitCosts(unitPrices, reservation.targetMarginBps),
    };
  }

  // ------------------------------------------------------------------ settle

  async settle(input: SettleInput): Promise<Settlement> {
    const target = await this.find(input.reservationId);
    const prices = await this.pricing.getVersionPrices(target.priceVersionId, target.modelId);
    const assessment = assess(input, prices);

    return inTransaction(this.prisma.client, async (tx) => {
      const { wallets, reservation } = await this.lockReservation(tx, target);
      if (reservation.usageRecord)
        return this.storedSettlement(reservation, reservation.usageRecord);

      const now = this.clock.now();
      if (reservation.status === 'RELEASED') {
        return this.recordAfterRelease(tx, reservation, input, assessment, now);
      }
      // HELD, or RECONCILE without a usage record: the sweeper parked an expired hold and the
      // real usage arrived afterwards.
      if (assessment.action === 'hold') {
        const parked = await tx.reservation.update({
          where: { id: reservation.id },
          data: { status: 'RECONCILE', statusReason: assessment.reasons.join(',') },
        });
        const record = await this.writeUsage(tx, parked, input, assessment, now, NOTHING_CHARGED);
        return this.storedSettlement(parked, record);
      }
      return this.close(tx, wallets, reservation, input, assessment, now);
    });
  }

  private async close(
    tx: Tx,
    wallets: LockedWallets,
    reservation: Reservation,
    input: SettleInput,
    assessment: Assessment,
    now: Date,
  ): Promise<Settlement> {
    const { workspaceId, amount: held } = reservation;
    const balance = wallets.get(workspaceId)?.available ?? 0n;
    const { charge } = assessment;

    const fromReserved = charge < held ? charge : held;
    const remainder = held - fromReserved;
    const excess = charge - fromReserved;
    const fromAvailable = excess < balance ? excess : balance;
    const writtenOff = excess - fromAvailable;
    const charged = fromReserved + fromAvailable;

    const revenue = platform('REVENUE_USAGE');
    const legs: Leg[] = [
      { from: reserved(workspaceId), to: revenue, amount: fromReserved },
      { from: reserved(workspaceId), to: available(workspaceId), amount: remainder },
      { from: available(workspaceId), to: revenue, amount: fromAvailable },
      { from: platform('WRITE_OFF'), to: revenue, amount: writtenOff },
    ].filter((leg) => leg.amount > 0n);
    if (legs.length > 0) {
      await this.ledger.post(tx, wallets, {
        type: assessment.action === 'release' ? 'RELEASE' : 'SETTLE',
        workspaceId,
        idempotencyKey: closeKey(reservation.id),
        legs,
        at: now,
        relatedRequestId: reservation.requestId,
        actorUserId: reservation.userId,
        actorApiKeyId: reservation.apiKeyId,
      });
    }
    const funded = await this.credits.consumeLots(tx, workspaceId, charged);
    const closed = await tx.reservation.update({
      where: { id: reservation.id },
      data: {
        status: assessment.action === 'release' ? 'RELEASED' : 'SETTLED',
        statusReason: assessment.action === 'release' ? 'REQUEST_FAILED' : null,
        charged,
        released: remainder,
        closedAt: now,
      },
    });
    const record = await this.writeUsage(tx, closed, input, assessment, now, {
      charged,
      writtenOff,
      ...funded,
    });
    return this.storedSettlement(closed, record);
  }

  /**
   * The hold is already gone, so nothing can be charged here. The usage is recorded and flagged
   * for an operator instead of being lost.
   */
  private async recordAfterRelease(
    tx: Tx,
    reservation: Reservation,
    input: SettleInput,
    assessment: Assessment,
    now: Date,
  ): Promise<Settlement> {
    const owed = assessment.action !== 'release';
    const record = await this.writeUsage(
      tx,
      reservation,
      input,
      owed
        ? { ...assessment, reasons: [...assessment.reasons, 'SETTLED_AFTER_RELEASE'] }
        : assessment,
      now,
      NOTHING_CHARGED,
    );
    return this.storedSettlement(reservation, record);
  }

  private async writeUsage(
    tx: Tx,
    reservation: Reservation,
    input: SettleInput,
    assessment: Assessment,
    now: Date,
    collected: Collected,
  ): Promise<UsageRecord> {
    const { usage } = assessment;
    const quantities = billableQuantities(usage);
    const reasons = [...assessment.reasons, ...(collected.writtenOff > 0n ? ['WRITTEN_OFF'] : [])];
    const cost = assessment.supplierCost;
    const margin = cost === null ? null : grossMarginBps(collected.charged, cost);
    return tx.usageRecord.create({
      data: {
        reservationId: reservation.id,
        requestId: reservation.requestId,
        workspaceId: reservation.workspaceId,
        userId: reservation.userId,
        apiKeyId: reservation.apiKeyId,
        modelId: reservation.modelId,
        funding: reservation.funding,
        surface: reservation.surface,
        outcome: OUTCOME[input.outcome],
        usageSource: SOURCE[usage.source],
        ...quantities,
        reasoningTokens: BigInt(usage.reasoningTokens),
        priceVersionId: reservation.priceVersionId,
        computedCharge: assessment.charge,
        charged: collected.charged,
        writtenOff: collected.writtenOff,
        chargedPaid: collected.paid,
        chargedPromo: collected.promo,
        supplierCost: cost,
        knownSupplierCost: assessment.knownSupplierCost,
        grossProfit: cost === null ? null : grossProfit(collected.charged, cost),
        grossMarginBps: clampToInt32(margin),
        reconciliation: reasons.length > 0 ? 'PENDING' : 'NONE',
        reconciliationReasons: reasons,
        createdAt: now,
        attempts: {
          create: assessment.attempts.map(({ attempt, cost: attemptCost }, position) => ({
            position,
            routeId: attempt.routeId,
            providerId: attempt.providerId,
            upstreamModel: attempt.upstreamModel,
            result: attempt.result,
            reachedProvider: attempt.reachedProvider,
            costVersionId: attempt.costVersionId,
            ...(attempt.landedUnitCosts
              ? { landedUnitCosts: pricesToJson(attempt.landedUnitCosts) }
              : {}),
            ...(attempt.usage ? { usage: { ...attempt.usage } } : {}),
            supplierCost: attemptCost,
          })),
        },
      },
    });
  }

  private storedSettlement(reservation: Reservation, record: UsageRecord): Settlement {
    return {
      charged: reservation.charged ?? 0n,
      released: reservation.released ?? 0n,
      usageRecordId: record.id,
      reconciliation: record.reconciliation === 'PENDING' ? 'pending' : 'none',
    };
  }

  // ------------------------------------------------------------------ release

  async release(reservationId: string, reason: string): Promise<void> {
    const target = await this.find(reservationId);
    await inTransaction(this.prisma.client, async (tx) => {
      const { wallets, reservation } = await this.lockReservation(tx, target);
      if (reservation.status !== 'HELD') return;
      const { workspaceId, amount } = reservation;
      const now = this.clock.now();
      if (amount > 0n) {
        await this.ledger.post(tx, wallets, {
          type: 'RELEASE',
          workspaceId,
          idempotencyKey: closeKey(reservation.id),
          legs: [{ from: reserved(workspaceId), to: available(workspaceId), amount }],
          at: now,
          relatedRequestId: reservation.requestId,
          actorUserId: reservation.userId,
          actorApiKeyId: reservation.apiKeyId,
          metadata: { reason },
        });
      }
      await tx.reservation.update({
        where: { id: reservation.id },
        data: {
          status: 'RELEASED',
          statusReason: reason,
          charged: 0n,
          released: amount,
          closedAt: now,
        },
      });
    });
  }

  // ------------------------------------------------------------------ helpers

  private async find(reservationId: string): Promise<Reservation> {
    const reservation = await this.prisma.client.reservation.findUnique({
      where: { id: reservationId },
    });
    if (!reservation || reservation.funding !== 'WALLET') {
      throw new BillingError('RESERVATION_NOT_FOUND', 'Reservation not found');
    }
    return reservation;
  }

  private async lockReservation(
    tx: Tx,
    target: Reservation,
  ): Promise<{ wallets: LockedWallets; reservation: ReservationWithUsage }> {
    const { wallets } = await this.ledger.lockWallet(tx, target.workspaceId);
    await tx.$queryRaw`SELECT id FROM reservations WHERE id = ${target.id} FOR UPDATE`;
    const reservation = await tx.reservation.findUniqueOrThrow({
      where: { id: target.id },
      include: { usageRecord: true },
    });
    return { wallets, reservation };
  }
}

interface Collected {
  charged: NanoUsd;
  writtenOff: NanoUsd;
  paid: NanoUsd;
  promo: NanoUsd;
}
const NOTHING_CHARGED: Collected = { charged: 0n, writtenOff: 0n, paid: 0n, promo: 0n };

function pricesToJson(prices: UnitPrices): Prisma.InputJsonObject {
  return Object.fromEntries(
    Object.entries(prices).map(([dimension, price]) => [dimension, String(price)]),
  );
}

/** A tiny charge against a large cost has an extreme negative ratio; the column is INTEGER. */
function clampToInt32(bps: bigint | null): number | null {
  if (bps === null) return null;
  const min = -2_147_483_648n;
  return Number(bps < min ? min : bps); // non-money: basis points
}
