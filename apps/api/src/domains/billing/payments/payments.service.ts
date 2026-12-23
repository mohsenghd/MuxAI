// Manual bank-transfer payments: REQUESTED -> SUBMITTED -> APPROVED | REJECTED.
// The rate, tax and credit are fixed when the payment is requested.
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  DIRECTORY_PORT,
  EVENT_BUS,
  formatNanoUsd,
  NOTIFICATION_PORT,
  type AdminPaymentDto,
  type AuditPort,
  type Clock,
  type CreatePaymentRequest,
  type DirectoryPort,
  type DomainEvent,
  type EventBus,
  type NotificationInput,
  type NotificationPort,
  type PageQuery,
  type PaymentDto,
  type PaymentStatus,
  type SessionPrincipal,
} from '@muxai/contracts';
import { taxForAmount, tomanToNanoUsd } from '@muxai/billing';
import type { Payment } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import {
  afterCursor,
  inTransaction,
  isUniqueViolation,
  NEWEST_FIRST,
  toPage,
} from '../database.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { LedgerService } from '../ledger/ledger.service.ts';
import { BillingSettingsService } from '../settings.service.ts';
import { normalizeBankReference } from './bank-reference.ts';

const MAX_BIGINT = 9_223_372_036_854_775_807n;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('PaymentsService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly settings: BillingSettingsService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(NOTIFICATION_PORT) private readonly notifications: NotificationPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ customer

  async create(principal: SessionPrincipal, input: CreatePaymentRequest): Promise<PaymentDto> {
    const { tomanPerUsd, taxBps } = await this.settings.get();
    const amountToman = BigInt(input.amountToman);
    const creditAmount = tomanToNanoUsd(amountToman, tomanPerUsd);
    if (creditAmount <= 0n || creditAmount > MAX_BIGINT) {
      throw AppError.badRequest('INVALID_AMOUNT', 'The amount is out of range');
    }
    const { taxToman, totalToman } = taxForAmount(amountToman, taxBps);
    const payment = await inTransaction(this.prisma.client, async (tx) => {
      const created = await tx.payment.create({
        data: {
          workspaceId: principal.workspaceId,
          purpose: input.purpose,
          amountToman,
          taxBps,
          taxToman,
          totalToman,
          tomanPerUsd,
          creditAmount,
          requestedByUserId: principal.userId,
          createdAt: this.clock.now(),
        },
      });
      await this.recordAudit(principal, created, 'payment.requested');
      return created;
    });
    return toPaymentDto(payment);
  }

  async submit(principal: SessionPrincipal, id: string, rawReference: string): Promise<PaymentDto> {
    const bankReference = normalizeBankReference(rawReference);
    if (bankReference.length < 3) {
      throw AppError.badRequest('INVALID_BANK_REFERENCE', 'The bank reference is too short');
    }
    const { workspaceId } = principal;
    try {
      const payment = await inTransaction(this.prisma.client, async (tx) => {
        const { count } = await tx.payment.updateMany({
          where: { id, workspaceId, status: 'REQUESTED' },
          data: { status: 'SUBMITTED', bankReference, submittedAt: this.clock.now() },
        });
        const current = await tx.payment.findFirst({ where: { id, workspaceId } });
        if (!current) throw AppError.notFound('Payment not found');
        if (count === 1) await this.recordAudit(principal, current, 'payment.submitted');
        else if (current.bankReference !== bankReference) {
          throw AppError.conflict(
            'PAYMENT_ALREADY_SUBMITTED',
            'A bank reference was already submitted',
          );
        }
        return current;
      });
      return toPaymentDto(payment);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw AppError.conflict(
          'BANK_REFERENCE_ALREADY_USED',
          'This bank reference was already used',
        );
      }
      throw error;
    }
  }

  async get(principal: SessionPrincipal, id: string): Promise<PaymentDto> {
    const payment = await this.prisma.client.payment.findFirst({
      where: { id, workspaceId: principal.workspaceId },
    });
    if (!payment) throw AppError.notFound('Payment not found');
    return toPaymentDto(payment);
  }

  async list(principal: SessionPrincipal, query: PageQuery) {
    const rows = await this.prisma.client.payment.findMany({
      where: { workspaceId: principal.workspaceId, ...afterCursor(query.cursor) },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, toPaymentDto);
  }

  // ------------------------------------------------------------------ operator

  async listForOperator(query: PageQuery & { status?: PaymentStatus | undefined }) {
    const rows = await this.prisma.client.payment.findMany({
      where: { ...(query.status ? { status: query.status } : {}), ...afterCursor(query.cursor) },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    const dtos = new Map(
      (await this.toAdminDtos(rows.slice(0, query.limit))).map((dto) => [dto.id, dto]),
    );
    return toPage(rows, query.limit, (row) => {
      const dto = dtos.get(row.id);
      if (!dto) throw new Error('payment missing from its own page');
      return dto;
    });
  }

  /** Idempotent: approving an approved payment returns it and posts nothing. */
  async approve(operator: SessionPrincipal, id: string): Promise<AdminPaymentDto> {
    const { payment, changed } = await inTransaction(this.prisma.client, async (tx) => {
      const now = this.clock.now();
      // A concurrent approval blocks here on the row lock and then matches zero rows.
      const { count } = await tx.payment.updateMany({
        where: { id, status: 'SUBMITTED', purpose: 'TOPUP' },
        data: { status: 'APPROVED', decidedAt: now, decidedByUserId: operator.userId },
      });
      const current = await tx.payment.findUnique({ where: { id } });
      if (!current) throw AppError.notFound('Payment not found');
      if (count === 0) {
        if (current.status === 'APPROVED') return { payment: current, changed: false };
        throw this.notDecidable(current);
      }
      const { wallets } = await this.ledger.lockWallet(tx, current.workspaceId);
      const { transaction } = await this.credits.credit(tx, wallets, {
        workspaceId: current.workspaceId,
        amount: current.creditAmount,
        lot: 'PAID',
        idempotencyKey: `payment:${current.id}`,
        at: now,
        externalReference: current.bankReference,
        original: {
          amount: current.amountToman,
          currency: 'TOMAN',
          tomanPerUsd: current.tomanPerUsd,
        },
        actorUserId: operator.userId,
        note: invoiceNumber(current),
        metadata: { paymentId: current.id },
      });
      const approved = await tx.payment.update({
        where: { id },
        data: { ledgerTransactionId: transaction.id },
      });
      await this.recordAudit(operator, approved, 'payment.approved');
      return { payment: approved, changed: true };
    });
    if (changed) {
      await this.announce(
        { type: 'payment.approved', workspaceId: payment.workspaceId, paymentId: payment.id },
        payment,
      );
    }
    return this.toAdminDto(payment);
  }

  async reject(operator: SessionPrincipal, id: string, reason: string): Promise<AdminPaymentDto> {
    const { payment, changed } = await inTransaction(this.prisma.client, async (tx) => {
      const { count } = await tx.payment.updateMany({
        where: { id, status: 'SUBMITTED' },
        data: {
          status: 'REJECTED',
          rejectionReason: reason,
          decidedAt: this.clock.now(),
          decidedByUserId: operator.userId,
        },
      });
      const current = await tx.payment.findUnique({ where: { id } });
      if (!current) throw AppError.notFound('Payment not found');
      if (count === 1) await this.recordAudit(operator, current, 'payment.rejected');
      else if (current.status !== 'REJECTED') throw this.notDecidable(current);
      return { payment: current, changed: count === 1 };
    });
    if (changed) {
      await this.announce(
        { type: 'payment.rejected', workspaceId: payment.workspaceId, paymentId: payment.id },
        payment,
      );
    }
    return this.toAdminDto(payment);
  }

  // ------------------------------------------------------------------ helpers

  private notDecidable(payment: Payment): AppError {
    return AppError.conflict(
      'PAYMENT_NOT_DECIDABLE',
      'The payment cannot be decided in its current state',
      {
        status: payment.status,
        purpose: payment.purpose,
      },
    );
  }

  /**
   * Called as the last step inside the financial transaction: if the audit entry cannot be
   * written, the change rolls back. An unaudited credit is worse than a failed approval.
   */
  private recordAudit(
    principal: SessionPrincipal,
    payment: Payment,
    action: string,
  ): Promise<void> {
    return this.audit.record({
      principal,
      workspaceId: payment.workspaceId,
      action,
      targetType: 'payment',
      targetId: payment.id,
      metadata: {
        invoiceNumber: invoiceNumber(payment),
        amountToman: payment.amountToman.toString(),
        creditUsd: formatNanoUsd(payment.creditAmount),
        bankReference: payment.bankReference,
        ledgerTransactionId: payment.ledgerTransactionId,
      },
    });
  }

  /** After commit. No financial state depends on delivery, so failures are logged, not thrown. */
  private async announce(
    event: DomainEvent & { paymentId: string },
    payment: Payment,
  ): Promise<void> {
    const notification: NotificationInput = {
      workspaceId: payment.workspaceId,
      userId: null,
      kind: event.type,
      params: {
        invoiceNumber: invoiceNumber(payment),
        creditUsd: formatNanoUsd(payment.creditAmount),
      },
      dedupeKey: `${event.type}:${payment.id}`,
    };
    try {
      this.events.publish(event);
    } catch (error) {
      this.logger.error(
        `event ${event.type} for payment ${payment.id} was not published: ${String(error)}`,
      );
    }
    try {
      await this.notifications.notify(notification);
    } catch (error) {
      this.logger.error(
        `notification ${event.type} for payment ${payment.id} failed: ${String(error)}`,
      );
    }
  }

  private async toAdminDto(payment: Payment): Promise<AdminPaymentDto> {
    const [dto] = await this.toAdminDtos([payment]);
    if (!dto) throw new Error('payment mapping failed');
    return dto;
  }

  private async toAdminDtos(payments: Payment[]): Promise<AdminPaymentDto[]> {
    if (payments.length === 0) return [];
    const present = (values: (string | null)[]) => [...new Set(values.filter((v) => v !== null))];
    const references = present(payments.map((p) => p.bankReference));
    const [workspaces, users, sameReference] = await Promise.all([
      this.directory.getWorkspaces(present(payments.map((p) => p.workspaceId))),
      this.directory.getUsers(
        present(payments.flatMap((p) => [p.requestedByUserId, p.decidedByUserId])),
      ),
      this.prisma.client.payment.findMany({
        where: { bankReference: { in: references } },
        select: { bankReference: true, workspaceId: true },
      }),
    ]);
    const names = new Map(workspaces.map((w) => [w.id, w.name]));
    const emails = new Map(users.map((u) => [u.id, u.email]));
    const email = (id: string | null) => (id ? (emails.get(id) ?? null) : null);
    return payments.map((payment) => ({
      ...toPaymentDto(payment),
      workspaceId: payment.workspaceId,
      workspaceName: names.get(payment.workspaceId) ?? payment.workspaceId,
      requestedByEmail: email(payment.requestedByUserId),
      decidedByEmail: email(payment.decidedByUserId),
      ledgerTransactionId: payment.ledgerTransactionId,
      referenceUsedElsewhere:
        payment.bankReference !== null &&
        sameReference.some(
          (p) => p.bankReference === payment.bankReference && p.workspaceId !== payment.workspaceId,
        ),
    }));
  }
}

/** Derived from two immutable columns, so it never changes. */
export function invoiceNumber(payment: Pick<Payment, 'createdAt' | 'invoiceSequence'>): string {
  const year = String(payment.createdAt.getUTCFullYear());
  return `MUX-${year}-${payment.invoiceSequence.toString().padStart(6, '0')}`;
}

export function toPaymentDto(payment: Payment): PaymentDto {
  return {
    id: payment.id,
    invoiceNumber: invoiceNumber(payment),
    purpose: payment.purpose,
    status: payment.status,
    createdAt: payment.createdAt.toISOString(),
    submittedAt: payment.submittedAt?.toISOString() ?? null,
    decidedAt: payment.decidedAt?.toISOString() ?? null,
    amountToman: payment.amountToman.toString(),
    taxBps: payment.taxBps,
    taxToman: payment.taxToman.toString(),
    totalToman: payment.totalToman.toString(),
    tomanPerUsd: payment.tomanPerUsd.toString(),
    creditUsd: formatNanoUsd(payment.creditAmount),
    bankReference: payment.bankReference,
    hasProof: payment.proofObjectId !== null,
    rejectionReason: payment.rejectionReason,
    subscriptionId: payment.subscriptionId,
  };
}
