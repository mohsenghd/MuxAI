// EntitlementPort: included usage of a subscription seat. This file never touches a wallet.
import { Inject, Injectable } from '@nestjs/common';
import {
  BillingError,
  CLOCK,
  formatNanoUsd,
  planToolsOf,
  type AllowanceInfo,
  type Authorization,
  type AuthorizeInput,
  type Clock,
  type EntitlementPort,
  type PlanRateLimit,
  type Principal,
  type SettleInput,
  type Settlement,
  type SubscriptionAllowanceDto,
} from '@muxai/contracts';
import { usagePeriodAt, type UsagePeriod } from '@muxai/billing';
import type {
  AllowanceMeter,
  PlanVersion,
  SubscriptionSeat,
  SubscriptionTerm,
} from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { lockMeter, ReservationsService } from '../charging/reservations.service.ts';
import { QuoteService, requestIdConflict, toAuthorization } from '../charging/quote.service.ts';
import { inTransaction, isUniqueViolation, type Tx } from '../database.ts';

export type TermWithPlan = SubscriptionTerm & { planVersion: PlanVersion };

export interface ActiveSeat {
  seat: SubscriptionSeat;
  term: TermWithPlan;
  period: UsagePeriod;
}

/** Terms that provide service at a moment. */
export const servingAt = (now: Date) => ({
  startsAt: { lte: now },
  endsAt: { gt: now },
  cancelledAt: null,
});

@Injectable()
export class EntitlementService implements EntitlementPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly quotes: QuoteService,
    private readonly reservations: ReservationsService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async authorize(input: AuthorizeInput): Promise<Authorization> {
    const now = this.clock.now();
    const candidate = await this.activeSeat(this.prisma.client, input.principal, now);
    if (!candidate) throw noSubscription();
    if (!allows(candidate.term.planVersion, input.modelId)) {
      throw new BillingError(
        'MODEL_NOT_IN_PLAN',
        'The subscription plan does not include this model',
        {
          modelId: input.modelId,
        },
      );
    }
    const prepared = await this.quotes.prepare(input);
    try {
      return await inTransaction(this.prisma.client, async (tx) => {
        const active = await this.activeSeat(tx, input.principal, now);
        if (!active) throw noSubscription();
        const meter = await this.lockCurrentMeter(tx, active);
        const existing = await tx.reservation.findUnique({ where: { requestId: input.requestId } });
        if (existing) return this.quotes.repeated(tx, existing, prepared, 'SUBSCRIPTION');

        const remaining = meter.limitAmount - meter.consumed - meter.reserved;
        if (remaining < prepared.maximum) {
          throw new BillingError(
            'ALLOWANCE_EXHAUSTED',
            'The included allowance does not cover this request',
            {
              resetAt: meter.periodEnd.toISOString(),
              limit: formatNanoUsd(meter.limitAmount),
              remaining: formatNanoUsd(remaining),
            },
          );
        }
        await tx.allowanceMeter.update({
          where: { id: meter.id },
          data: { reserved: meter.reserved + prepared.maximum },
        });
        const reservation = await this.quotes.createReservation(tx, prepared, {
          funding: 'SUBSCRIPTION',
          budgetIds: [],
          allowanceMeterId: meter.id,
        });
        return toAuthorization(reservation, prepared.price.unitPrices);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw requestIdConflict();
      throw error;
    }
  }

  settle(input: SettleInput): Promise<Settlement> {
    return this.reservations.settle(input);
  }

  release(reservationId: string, reason: string): Promise<void> {
    return this.reservations.release(reservationId, reason);
  }

  /** The caller's own seat as shown to them. */
  async allowanceDto(principal: Principal): Promise<SubscriptionAllowanceDto | null> {
    const info = await this.getAllowance(principal);
    return (
      info && {
        ...info,
        limit: formatNanoUsd(info.limit),
        consumed: formatNanoUsd(info.consumed),
        reserved: formatNanoUsd(info.reserved),
        remaining: formatNanoUsd(info.remaining),
        tools: planToolsOf(info.tools),
      }
    );
  }

  async getAllowance(principal: Principal): Promise<AllowanceInfo | null> {
    const now = this.clock.now();
    const active = await this.activeSeat(this.prisma.client, principal, now);
    if (!active) return null;
    const { seat, term, period } = active;
    const plan = term.planVersion;
    const meter = await this.prisma.client.allowanceMeter.findUnique({
      where: { seatId_periodStart: { seatId: seat.id, periodStart: period.start } },
    });
    const { endsAt } = await this.prisma.client.subscription.findUniqueOrThrow({
      where: { id: seat.subscriptionId },
      select: { endsAt: true },
    });
    const limit = meter?.limitAmount ?? plan.allowancePerSeat;
    const consumed = meter?.consumed ?? 0n;
    const reserved = meter?.reserved ?? 0n;
    return {
      subscriptionId: seat.subscriptionId,
      seatId: seat.id,
      planName: plan.name,
      limit,
      consumed,
      reserved,
      remaining: limit - consumed - reserved,
      resetAt: period.end.toISOString(),
      expiresAt: (endsAt ?? term.endsAt).toISOString(),
      allowedModels: plan.allModels ? null : plan.allowedModels,
      // Written only from validated plan input.
      rateLimits: plan.rateLimits as unknown as PlanRateLimit[],
      tools: planToolsOf(plan.tools),
    };
  }

  /** The caller's seat, if its subscription provides service now. API keys never have one. */
  private async activeSeat(
    client: Tx,
    principal: Principal,
    now: Date,
  ): Promise<ActiveSeat | null> {
    if (principal.kind !== 'session') return null;
    const { workspaceId, userId } = principal;
    // Not findUnique: with an include that varies, Prisma turns it into overlapping batch queries.
    const seat = await client.subscriptionSeat.findFirst({
      where: { workspaceId, userId },
      include: {
        subscription: {
          include: { terms: { where: servingAt(now), include: { planVersion: true }, take: 1 } },
        },
      },
    });
    const term = seat?.subscription.terms[0];
    if (!seat || !term || seat.subscription.status !== 'ACTIVE') return null;
    if (seat.position > term.planVersion.seatCount) return null; // renewed with fewer seats
    return { seat, term, period: usagePeriodAt(term.anchorAt, now) };
  }

  private async lockCurrentMeter(
    tx: Tx,
    { seat, term, period }: ActiveSeat,
  ): Promise<AllowanceMeter> {
    const key = { seatId: seat.id, periodStart: period.start };
    await tx.allowanceMeter.createMany({
      data: [{ ...key, periodEnd: period.end, limitAmount: term.planVersion.allowancePerSeat }],
      skipDuplicates: true,
    });
    const { id } = await tx.allowanceMeter.findUniqueOrThrow({
      where: { seatId_periodStart: key },
      select: { id: true },
    });
    return lockMeter(tx, id);
  }
}

function allows(plan: PlanVersion, modelId: string): boolean {
  return plan.allModels || plan.allowedModels.includes(modelId);
}

function noSubscription(): BillingError {
  return new BillingError('NO_ACTIVE_SUBSCRIPTION', 'No active subscription seat for this user');
}
