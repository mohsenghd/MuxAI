// Subscription lifecycle: PENDING_PAYMENT -> ACTIVE -> EXPIRED | CANCELLED.
//
// Every paid term is one immutable row. Lock order: payment, subscription, wallet.
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  EVENT_BUS,
  formatNanoUsd,
  NOTIFICATION_PORT,
  type AdminSubscriptionDto,
  type AdminSubscriptionsQuery,
  type AuditPort,
  type Clock,
  type DirectoryPort,
  type DomainEvent,
  type EventBus,
  type NanoUsd,
  type NotificationPort,
  type SeatDto,
  type SessionPrincipal,
  type SubscriptionDto,
} from '@muxai/contracts';
import { addMonths, usagePeriodAt } from '@muxai/billing';
import type {
  BillingInterval,
  LedgerTransaction,
  PlanVersion,
  Prisma,
  Subscription,
  SubscriptionTerm,
} from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import {
  afterCursor,
  inTransaction,
  isUniqueViolation,
  NEWEST_FIRST,
  toPage,
  type Tx,
} from '../database.ts';
import { platform } from '../ledger/accounts.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { LedgerService } from '../ledger/ledger.service.ts';
import { issuePayment, type PaymentRow } from '../payments/payment-issue.ts';
import { BillingSettingsService } from '../settings.service.ts';
import { servingAt, type TermWithPlan } from './entitlement.service.ts';
import { PlansService, toPlanDto } from './plans.service.ts';

const RENEWAL_NOTICE_MS = 7 * 86_400_000;
const MONTHS: Record<BillingInterval, number> = { MONTHLY: 1, ANNUAL: 12 };
const OPEN = { status: { in: ['REQUESTED', 'SUBMITTED'] } } satisfies Prisma.PaymentWhereInput;

const DETAILS = {
  planVersion: true,
  terms: { include: { planVersion: true }, orderBy: { startsAt: 'asc' } },
  seats: {
    orderBy: { position: 'asc' },
    include: { meters: { orderBy: { periodStart: 'desc' }, take: 1 } },
  },
  payments: { where: OPEN, orderBy: { createdAt: 'desc' }, take: 1 },
} satisfies Prisma.SubscriptionInclude;
type SubscriptionRow = Prisma.SubscriptionGetPayload<{ include: typeof DETAILS }>;

export interface Checkout {
  subscriptionId: string;
  payment: PaymentRow;
}

@Injectable()
export class SubscriptionsService implements OnModuleInit {
  private readonly logger = new Logger('SubscriptionsService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlansService,
    private readonly settings: BillingSettingsService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(NOTIFICATION_PORT) private readonly notifications: NotificationPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  onModuleInit(): void {
    // Frees the seat of somebody who left. Access itself is already refused by the guard.
    this.events.subscribe('member.removed', async ({ workspaceId, userId }) => {
      await this.prisma.client.subscriptionSeat.updateMany({
        where: { workspaceId, userId },
        data: { userId: null, assignedAt: null },
      });
    });
  }

  // ------------------------------------------------------------------ buying

  async checkout(
    principal: SessionPrincipal,
    input: { planId: string; interval: BillingInterval },
  ): Promise<Checkout> {
    const plan = await this.plans.onSale(input.planId);
    const price = priceOf(plan, input.interval);
    const settings = await this.settings.get();
    const { workspaceId, userId } = principal;
    return inTransaction(this.prisma.client, async (tx) => {
      await this.ledger.lockOpenWallet(tx, workspaceId);
      const now = this.clock.now();
      const subscription = await tx.subscription.create({
        data: { workspaceId, planVersionId: plan.id, interval: input.interval, createdAt: now },
      });
      const payment = await issuePayment(tx, settings, {
        purpose: 'SUBSCRIPTION',
        price,
        subscriptionId: subscription.id,
        planVersionId: plan.id,
        interval: input.interval,
        workspaceId,
        requestedByUserId: userId,
        at: now,
      });
      await this.record(tx, principal, subscription, 'subscription.requested', {
        plan: plan.name,
        interval: input.interval,
        paymentId: payment.id,
      });
      return { subscriptionId: subscription.id, payment };
    });
  }

  /** Issue the payment for the next term, at the plan's current version and price. */
  async renew(
    principal: SessionPrincipal | null,
    workspaceId: string,
    id: string,
    interval?: BillingInterval,
  ): Promise<Checkout> {
    const settings = await this.settings.get();
    const known = await this.prisma.client.subscription.findFirst({
      where: { id, workspaceId },
      include: { planVersion: true },
    });
    if (!known) throw AppError.notFound('Subscription not found');
    const plan = await this.plans.onSale(known.planVersion.planId);
    return inTransaction(this.prisma.client, async (tx) => {
      const subscription = await this.lock(tx, id);
      if (subscription.status !== 'ACTIVE' && subscription.status !== 'EXPIRED') {
        throw AppError.conflict(
          'SUBSCRIPTION_NOT_ACTIVE',
          'Only an active or expired subscription can be renewed',
        );
      }
      await this.ledger.lockOpenWallet(tx, workspaceId);
      const now = this.clock.now();
      const ahead = await tx.subscriptionTerm.count({
        where: { subscriptionId: id, startsAt: { gt: now }, cancelledAt: null },
      });
      if (ahead > 0 || (await tx.payment.count({ where: { subscriptionId: id, ...OPEN } })) > 0) {
        throw AppError.conflict(
          'RENEWAL_ALREADY_REQUESTED',
          'The next term is already requested or paid',
        );
      }
      const chosen = interval ?? subscription.interval;
      const payment = await issuePayment(tx, settings, {
        purpose: 'SUBSCRIPTION',
        price: priceOf(plan, chosen),
        subscriptionId: id,
        planVersionId: plan.id,
        interval: chosen,
        workspaceId,
        requestedByUserId: principal?.userId ?? null,
        at: now,
      });
      await this.record(tx, principal, subscription, 'subscription.renewal_requested', {
        paymentId: payment.id,
      });
      return { subscriptionId: id, payment };
    });
  }

  // ------------------------------------------------------------------ called by payments

  /** A payment for a cancelled subscription must not be submitted or approved. */
  async assertPayable(tx: Tx, subscriptionId: string): Promise<Subscription> {
    const subscription = await this.lock(tx, subscriptionId);
    if (subscription.status === 'CANCELLED') {
      throw AppError.conflict('SUBSCRIPTION_CANCELLED', 'The subscription was cancelled');
    }
    return subscription;
  }

  /** Inside the approval transaction: defer the payment, open the term, activate. */
  async activate(
    tx: Tx,
    payment: PaymentRow,
    operator: SessionPrincipal,
    now: Date,
    note: string,
  ): Promise<LedgerTransaction> {
    const { subscriptionId, planVersion: plan, interval, workspaceId } = payment;
    if (!subscriptionId || !plan || !interval) throw new Error('not a subscription payment');
    const subscription = await this.assertPayable(tx, subscriptionId);
    const { wallets } = await this.ledger.lockOpenWallet(tx, workspaceId);

    const { transaction } = await this.ledger.post(tx, new Map(), {
      type: 'SUBSCRIPTION_PAYMENT',
      workspaceId,
      idempotencyKey: `payment:${payment.id}`,
      legs: [
        {
          from: platform('EXTERNAL_PAYMENTS'),
          to: platform('SUBSCRIPTION_DEFERRED'),
          amount: payment.creditAmount,
        },
      ],
      at: now,
      externalReference: payment.bankReference,
      original: {
        amount: payment.amountToman,
        currency: 'TOMAN',
        tomanPerUsd: payment.tomanPerUsd,
      },
      actorUserId: operator.userId,
      note,
      metadata: { paymentId: payment.id, subscriptionId },
    });

    // An unexpired subscription continues without a gap and keeps its anchor.
    const last = await tx.subscriptionTerm.findFirst({
      where: { subscriptionId },
      orderBy: { endsAt: 'desc' },
    });
    const continues = last !== null && last.endsAt > now;
    const anchorAt = continues ? last.anchorAt : now;
    const startMonth = continues ? last.startMonth + last.months : 0;
    const months = MONTHS[interval];
    const term = await tx.subscriptionTerm.create({
      data: {
        subscriptionId,
        workspaceId,
        planVersionId: plan.id,
        paymentId: payment.id,
        interval,
        amount: payment.creditAmount,
        anchorAt,
        startMonth,
        months,
        startsAt: addMonths(anchorAt, startMonth),
        endsAt: addMonths(anchorAt, startMonth + months),
        createdAt: now,
      },
    });
    await tx.subscriptionSeat.createMany({
      data: Array.from({ length: plan.seatCount }, (_, i) => ({
        subscriptionId,
        workspaceId,
        position: i + 1,
      })),
      skipDuplicates: true,
    });
    await tx.subscription.update({
      where: { id: subscriptionId },
      data: {
        status: 'ACTIVE',
        planVersionId: plan.id,
        interval,
        startsAt: continues ? subscription.startsAt : term.startsAt,
        endsAt: term.endsAt,
        cancelAtPeriodEnd: false,
      },
    });
    if (plan.apiCreditGrant > 0n) {
      await this.credits.credit(tx, wallets, {
        workspaceId,
        amount: plan.apiCreditGrant,
        lot: 'PROMO',
        expiresAt: term.endsAt,
        idempotencyKey: `subscription-grant:${term.id}`,
        at: now,
        actorUserId: operator.userId,
        relatedTransactionId: transaction.id,
        note: plan.name,
      });
    }
    return transaction;
  }

  /** A rejected first payment ends the request; a rejected renewal changes nothing. */
  async paymentRejected(tx: Tx, subscriptionId: string, now: Date): Promise<void> {
    await this.lock(tx, subscriptionId);
    await tx.subscription.updateMany({
      where: { id: subscriptionId, status: 'PENDING_PAYMENT' },
      data: { status: 'CANCELLED', cancelledAt: now },
    });
  }

  // ------------------------------------------------------------------ cancelling and expiry

  async cancel(principal: SessionPrincipal, id: string): Promise<SubscriptionDto> {
    await inTransaction(this.prisma.client, async (tx) => {
      const subscription = await this.lockOwned(tx, principal.workspaceId, id);
      if (subscription.status === 'PENDING_PAYMENT') {
        if ((await tx.payment.count({ where: { subscriptionId: id, status: 'SUBMITTED' } })) > 0) {
          throw AppError.conflict('PAYMENT_UNDER_REVIEW', 'The payment is under review');
        }
        await tx.subscription.update({
          where: { id },
          data: { status: 'CANCELLED', cancelledAt: this.clock.now() },
        });
      } else if (subscription.status === 'ACTIVE') {
        if (subscription.cancelAtPeriodEnd) return;
        await tx.subscription.update({ where: { id }, data: { cancelAtPeriodEnd: true } });
      } else {
        throw notActive();
      }
      await this.record(tx, principal, subscription, 'subscription.cancelled', {
        immediately: false,
      });
    });
    return this.get(principal, id);
  }

  /** Operator: end the service now. A refund of the unused time is a separate, explicit step. */
  async cancelNow(
    operator: SessionPrincipal,
    id: string,
    reason: string,
  ): Promise<AdminSubscriptionDto> {
    await inTransaction(this.prisma.client, async (tx) => {
      const subscription = await this.lock(tx, id);
      if (subscription.status === 'CANCELLED' || subscription.status === 'EXPIRED')
        throw notActive();
      await this.endNow(tx, operator, subscription, reason);
    });
    const [dto] = await this.toAdminDtos(
      await this.prisma.client.subscription.findMany({ where: { id }, include: DETAILS }),
    );
    if (!dto) throw AppError.notFound('Subscription not found');
    return dto;
  }

  /** Service ends now; revenue follows the ordinary rule for a cancelled term. */
  private async endNow(
    tx: Tx,
    principal: SessionPrincipal | null,
    subscription: Subscription,
    reason: string,
  ): Promise<void> {
    const { id } = subscription;
    const now = this.clock.now();
    await tx.subscriptionTerm.updateMany({
      where: { subscriptionId: id, endsAt: { gt: now }, cancelledAt: null },
      data: { cancelledAt: now },
    });
    await tx.subscription.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledAt: now },
    });
    await this.record(tx, principal, subscription, 'subscription.cancelled', {
      immediately: true,
      reason,
    });
  }

  /** For a deleted workspace: end every subscription and free the seats. Idempotent. */
  async endAll(workspaceId: string, reason: string): Promise<void> {
    const open = await this.prisma.client.subscription.findMany({
      where: { workspaceId, status: { in: ['PENDING_PAYMENT', 'ACTIVE'] } },
      select: { id: true },
    });
    for (const { id } of open) {
      await inTransaction(this.prisma.client, async (tx) => {
        const subscription = await this.lock(tx, id);
        if (subscription.status !== 'PENDING_PAYMENT' && subscription.status !== 'ACTIVE') return;
        await this.endNow(tx, null, subscription, reason);
      });
    }
    await this.prisma.client.subscriptionSeat.updateMany({
      where: { workspaceId, userId: { not: null } },
      data: { userId: null, assignedAt: null },
    });
  }

  /** Job: end subscriptions whose last paid term is over and issue due renewal invoices. */
  async runLifecycle(): Promise<{ ended: number; invoiced: number }> {
    const now = this.clock.now();
    const due = await this.prisma.client.subscription.findMany({
      where: { status: 'ACTIVE', endsAt: { lte: now } },
      select: { id: true },
    });
    let ended = 0;
    for (const { id } of due) {
      const subscription = await inTransaction(this.prisma.client, async (tx) => {
        const current = await this.lock(tx, id);
        if (current.status !== 'ACTIVE' || !current.endsAt || current.endsAt > now) return null;
        const cancelled = current.cancelAtPeriodEnd;
        const updated = await tx.subscription.update({
          where: { id },
          data: cancelled
            ? { status: 'CANCELLED', cancelledAt: current.endsAt }
            : { status: 'EXPIRED' },
        });
        await this.record(tx, null, updated, 'subscription.expired', { cancelled });
        return updated;
      });
      if (!subscription) continue;
      ended += 1;
      await this.announce({
        type: 'subscription.expired',
        workspaceId: subscription.workspaceId,
        subscriptionId: id,
      });
    }

    const renewing = await this.prisma.client.subscription.findMany({
      where: {
        status: 'ACTIVE',
        cancelAtPeriodEnd: false,
        endsAt: { gt: now, lte: new Date(now.getTime() + RENEWAL_NOTICE_MS) },
        planVersion: { renewalRule: 'INVOICE' },
        payments: { none: { createdAt: { gt: new Date(now.getTime() - RENEWAL_NOTICE_MS) } } },
      },
    });
    let invoiced = 0;
    for (const { id, workspaceId } of renewing) {
      try {
        const { payment } = await this.renew(null, workspaceId, id);
        invoiced += 1;
        await this.notify(workspaceId, 'subscription.renewal_due', payment.id, {
          valueUsd: formatNanoUsd(payment.creditAmount),
        });
      } catch (error) {
        // Archived plan or a renewal requested meanwhile: nothing to invoice.
        if (!(error instanceof AppError)) throw error;
      }
    }
    return { ended, invoiced };
  }

  /** After commit; failures never affect the subscription. */
  async announce(
    event: Extract<DomainEvent, { type: 'subscription.activated' | 'subscription.expired' }>,
  ): Promise<void> {
    try {
      this.events.publish(event);
    } catch (error) {
      this.logger.error(`event ${event.type} was not published: ${String(error)}`);
    }
    await this.notify(
      event.workspaceId,
      event.type,
      `${event.subscriptionId}:${this.clock.now().toISOString()}`,
      {},
    );
  }

  private async notify(
    workspaceId: string,
    kind: string,
    dedupe: string,
    params: Record<string, string>,
  ): Promise<void> {
    try {
      await this.notifications.notify({
        workspaceId,
        userId: null,
        kind,
        params,
        dedupeKey: `${kind}:${dedupe}`,
      });
    } catch (error) {
      this.logger.error(`notification ${kind} failed: ${String(error)}`);
    }
  }

  // ------------------------------------------------------------------ seats

  async assignSeat(
    principal: SessionPrincipal,
    id: string,
    seatId: string,
    userId: string,
  ): Promise<SubscriptionDto> {
    const { workspaceId } = principal;
    if (!(await this.directory.isActiveMember(workspaceId, userId))) {
      throw AppError.badRequest(
        'NOT_A_MEMBER',
        'The user is not an active member of this workspace',
      );
    }
    try {
      await inTransaction(this.prisma.client, async (tx) => {
        const subscription = await this.lockOwned(tx, workspaceId, id);
        if (subscription.status !== 'ACTIVE') throw notActive();
        const seat = await tx.subscriptionSeat.findFirst({
          where: { id: seatId, subscriptionId: id },
        });
        if (!seat) throw AppError.notFound('Seat not found');
        if (seat.userId === userId) return;
        if (seat.userId) throw AppError.conflict('SEAT_OCCUPIED', 'Unassign the seat first');
        // A seat of a subscription that has ended does not block a new one.
        await tx.subscriptionSeat.updateMany({
          where: {
            workspaceId,
            userId,
            subscription: { status: { in: ['EXPIRED', 'CANCELLED'] } },
          },
          data: { userId: null, assignedAt: null },
        });
        await tx.subscriptionSeat.update({
          where: { id: seatId },
          data: { userId, assignedAt: this.clock.now() },
        });
        await this.record(tx, principal, subscription, 'subscription.seat_assigned', {
          seatId,
          userId,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw AppError.conflict(
          'USER_ALREADY_SEATED',
          'The user already has a seat in this workspace',
        );
      }
      throw error;
    }
    return this.get(principal, id);
  }

  async unassignSeat(
    principal: SessionPrincipal,
    id: string,
    seatId: string,
  ): Promise<SubscriptionDto> {
    await inTransaction(this.prisma.client, async (tx) => {
      const subscription = await this.lockOwned(tx, principal.workspaceId, id);
      const seat = await tx.subscriptionSeat.findFirst({
        where: { id: seatId, subscriptionId: id },
      });
      if (!seat) throw AppError.notFound('Seat not found');
      if (!seat.userId) return;
      await tx.subscriptionSeat.update({
        where: { id: seatId },
        data: { userId: null, assignedAt: null },
      });
      await this.record(tx, principal, subscription, 'subscription.seat_unassigned', {
        seatId,
        userId: seat.userId,
      });
    });
    return this.get(principal, id);
  }

  // ------------------------------------------------------------------ reading

  async list(principal: SessionPrincipal): Promise<SubscriptionDto[]> {
    return this.toDtos(
      await this.prisma.client.subscription.findMany({
        where: { workspaceId: principal.workspaceId },
        include: DETAILS,
        orderBy: NEWEST_FIRST,
      }),
    );
  }

  async get(principal: SessionPrincipal, id: string): Promise<SubscriptionDto> {
    const [dto] = await this.toDtos(
      await this.prisma.client.subscription.findMany({
        where: { id, workspaceId: principal.workspaceId },
        include: DETAILS,
      }),
    );
    if (!dto) throw AppError.notFound('Subscription not found');
    return dto;
  }

  async listForOperator(query: AdminSubscriptionsQuery) {
    const rows = await this.prisma.client.subscription.findMany({
      where: {
        ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...afterCursor(query.cursor),
      },
      include: DETAILS,
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    const page = toPage(rows, query.limit, (row) => row);
    return { data: await this.toAdminDtos(page.data), nextCursor: page.nextCursor };
  }

  private async toAdminDtos(rows: SubscriptionRow[]): Promise<AdminSubscriptionDto[]> {
    const dtos = await this.toDtos(rows);
    const workspaces = await this.directory.getWorkspaces([
      ...new Set(rows.map((r) => r.workspaceId)),
    ]);
    const names = new Map(workspaces.map((w) => [w.id, w.name]));
    return dtos.map((dto, i) => {
      const workspaceId = rows[i]?.workspaceId ?? '';
      return { ...dto, workspaceId, workspaceName: names.get(workspaceId) ?? workspaceId };
    });
  }

  private async toDtos(rows: SubscriptionRow[]): Promise<SubscriptionDto[]> {
    const now = this.clock.now();
    const userIds = rows.flatMap((row) =>
      row.seats.flatMap((seat) => (seat.userId ? [seat.userId] : [])),
    );
    const users = new Map(
      (await this.directory.getUsers([...new Set(userIds)])).map((u) => [u.id, u]),
    );
    return rows.map((row) => {
      const serving =
        row.status === 'ACTIVE' ? row.terms.find((term) => serves(term, now)) : undefined;
      const plan = serving?.planVersion ?? row.planVersion;
      return {
        id: row.id,
        status: row.status,
        plan: toPlanDto(plan),
        interval: serving?.interval ?? row.interval,
        createdAt: row.createdAt.toISOString(),
        startsAt: row.startsAt?.toISOString() ?? null,
        endsAt: row.endsAt?.toISOString() ?? null,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        cancelledAt: row.cancelledAt?.toISOString() ?? null,
        openPaymentId: row.payments[0]?.id ?? null,
        seats: row.seats
          .filter((seat) => seat.position <= plan.seatCount)
          .map((seat) => {
            const user = seat.userId ? users.get(seat.userId) : undefined;
            return {
              id: seat.id,
              position: seat.position,
              user: seat.userId
                ? { id: seat.userId, name: user?.name ?? seat.userId, email: user?.email ?? '' }
                : null,
              assignedAt: seat.assignedAt?.toISOString() ?? null,
              usage: serving ? seatUsage(serving, seat.meters[0], now) : null,
            };
          }),
      };
    });
  }

  // ------------------------------------------------------------------ helpers

  private async lock(tx: Tx, id: string): Promise<Subscription> {
    await tx.$queryRaw`SELECT id FROM subscriptions WHERE id = ${id} FOR UPDATE`;
    const subscription = await tx.subscription.findUnique({ where: { id } });
    if (!subscription) throw AppError.notFound('Subscription not found');
    return subscription;
  }

  private async lockOwned(tx: Tx, workspaceId: string, id: string): Promise<Subscription> {
    const subscription = await this.lock(tx, id);
    if (subscription.workspaceId !== workspaceId) throw AppError.notFound('Subscription not found');
    return subscription;
  }

  private record(
    tx: Tx,
    principal: SessionPrincipal | null,
    subscription: Subscription,
    action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: subscription.workspaceId,
        action,
        targetType: 'subscription',
        targetId: subscription.id,
        metadata,
      },
      { transaction: tx },
    );
  }
}

function serves(term: SubscriptionTerm, now: Date): boolean {
  const { startsAt, endsAt } = servingAt(now);
  return term.startsAt <= startsAt.lte && term.endsAt > endsAt.gt && term.cancelledAt === null;
}

function seatUsage(
  term: TermWithPlan,
  meter: { periodStart: Date; limitAmount: bigint; consumed: bigint; reserved: bigint } | undefined,
  now: Date,
): SeatDto['usage'] {
  const period = usagePeriodAt(term.anchorAt, now);
  const current = meter?.periodStart.getTime() === period.start.getTime() ? meter : undefined;
  const limit = current?.limitAmount ?? term.planVersion.allowancePerSeat;
  const consumed = current?.consumed ?? 0n;
  const reserved = current?.reserved ?? 0n;
  return {
    limit: formatNanoUsd(limit),
    consumed: formatNanoUsd(consumed),
    reserved: formatNanoUsd(reserved),
    remaining: formatNanoUsd(limit - consumed - reserved),
    resetAt: period.end.toISOString(),
  };
}

function priceOf(plan: PlanVersion, interval: BillingInterval): NanoUsd {
  const price = interval === 'MONTHLY' ? plan.monthlyPrice : plan.annualPrice;
  if (price === null) {
    throw AppError.conflict('PLAN_NOT_AVAILABLE', 'The plan is not sold for this interval');
  }
  return price;
}

function notActive(): AppError {
  return AppError.conflict('SUBSCRIPTION_NOT_ACTIVE', 'The subscription is not active');
}
