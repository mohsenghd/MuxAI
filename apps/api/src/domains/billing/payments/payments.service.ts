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
  payeeDtoSchema,
  sellerDtoSchema,
  NOTIFICATION_PORT,
  STORAGE_PORT,
  type AdminPaymentDto,
  type AuditPort,
  type Clock,
  type CreatePaymentRequest,
  type DatedPageQuery,
  type DirectoryPort,
  type DomainEvent,
  type EventBus,
  type NanoUsd,
  type NotificationInput,
  type NotificationPort,
  type PageQuery,
  type PaymentDetailsDto,
  type PaymentDto,
  type PaymentStatus,
  type InvoiceDto,
  type SessionPrincipal,
  type StoragePort,
} from '@muxai/contracts';
import type { LedgerTransaction, Payment } from '@muxai/database';
import type { FileResponse } from '../../../common/downloads/send-file.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import {
  afterCursor,
  inTransaction,
  isUniqueViolation,
  NEWEST_FIRST,
  toPage,
  type Tx,
} from '../database.ts';
import { createdWithin } from '../reports/range.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { LedgerService } from '../ledger/ledger.service.ts';
import {
  BillingSettingsService,
  invoiceParties,
  type InvoiceParties,
} from '../settings.service.ts';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.ts';
import { issuePayment, WITH_PLAN, type PaymentRow } from './payment-issue.ts';
import { PAYMENT_PROVIDER, type PaymentProvider } from './payment-provider.ts';
import { detectProofType } from './proof-file.ts';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('PaymentsService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly settings: BillingSettingsService,
    private readonly subscriptions: SubscriptionsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(NOTIFICATION_PORT) private readonly notifications: NotificationPort,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ customer

  async create(
    principal: SessionPrincipal,
    input: CreatePaymentRequest,
  ): Promise<PaymentDetailsDto> {
    const settings = await this.settings.get();
    const payment = await inTransaction(this.prisma.client, async (tx) => {
      await this.ledger.lockOpenWallet(tx, principal.workspaceId);
      const created = await issuePayment(tx, settings, {
        purpose: 'TOPUP',
        amountToman: BigInt(input.amountToman),
        workspaceId: principal.workspaceId,
        requestedByUserId: principal.userId,
        at: this.clock.now(),
      });
      await this.recordAudit(tx, principal, created, 'payment.requested');
      return created;
    });
    return this.withParties(payment);
  }

  async submit(principal: SessionPrincipal, id: string, rawReference: string): Promise<PaymentDto> {
    const bankReference = this.provider.parseReference(rawReference);
    const { workspaceId } = principal;
    const parties = invoiceParties(await this.settings.get());
    try {
      const payment = await inTransaction(this.prisma.client, async (tx) => {
        const { count } = await tx.payment.updateMany({
          where: { id, workspaceId, status: 'REQUESTED' },
          data: {
            status: 'SUBMITTED',
            bankReference,
            submittedAt: this.clock.now(),
            invoiceParties: { ...parties },
          },
        });
        const current = await tx.payment.findFirst({
          where: { id, workspaceId },
          include: WITH_PLAN,
        });
        if (!current) throw AppError.notFound('Payment not found');
        if (count === 1) {
          if (current.subscriptionId)
            await this.subscriptions.assertPayable(tx, current.subscriptionId);
          await this.recordAudit(tx, principal, current, 'payment.submitted');
        } else if (current.bankReference !== bankReference) {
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

  async get(principal: SessionPrincipal, id: string): Promise<PaymentDetailsDto> {
    return this.withParties(await this.find(principal.workspaceId, id));
  }

  async list(principal: SessionPrincipal, query: DatedPageQuery) {
    const rows = await this.prisma.client.payment.findMany({
      where: {
        workspaceId: principal.workspaceId,
        ...createdWithin(query),
        ...afterCursor(query.cursor),
      },
      include: WITH_PLAN,
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, toPaymentDto);
  }

  // ------------------------------------------------------------------ invoice and proof

  async withParties(payment: PaymentRow): Promise<PaymentDetailsDto> {
    return { ...toPaymentDto(payment), ...(await this.partiesOf(payment)) };
  }

  private async partiesOf(payment: PaymentRow): Promise<InvoiceParties> {
    if (payment.invoiceParties === null) return invoiceParties(await this.settings.get());
    const { seller, payee } = payment.invoiceParties as Record<string, unknown>;
    return { seller: sellerDtoSchema.parse(seller), payee: payeeDtoSchema.parse(payee) };
  }

  /** `workspaceId` null = operator, any workspace. */
  async invoice(workspaceId: string | null, id: string): Promise<InvoiceDto> {
    const payment = await this.find(workspaceId, id);
    const workspace = await this.directory.getWorkspace(payment.workspaceId);
    return {
      kind: 'PRO_FORMA',
      payment: toPaymentDto(payment),
      ...(await this.partiesOf(payment)),
      customer: { workspaceId: payment.workspaceId, name: workspace?.name ?? payment.workspaceId },
      line: {
        purpose: payment.purpose,
        planName: payment.planVersion?.name ?? null,
        interval: payment.interval,
        seatCount: payment.planVersion?.seatCount ?? null,
      },
    };
  }

  async attachProof(
    principal: SessionPrincipal,
    id: string,
    file: { name: string; body: Uint8Array },
  ): Promise<PaymentDto> {
    const { workspaceId } = principal;
    const contentType = detectProofType(file.body);
    const previous = await this.find(workspaceId, id);
    if (!isEditable(previous)) throw notEditable();
    const stored = await this.storage.put(
      { workspaceId, area: 'payments', name: file.name },
      file.body,
      {
        contentType,
      },
    );
    const discard = (objectId: string) =>
      this.storage
        .delete({ workspaceId, area: 'payments', objectId }, principal)
        .catch((error: unknown) => {
          this.logger.error(`proof ${objectId} was not deleted: ${String(error)}`);
        });
    try {
      const updated = await inTransaction(this.prisma.client, async (tx) => {
        const { count } = await tx.payment.updateMany({
          where: {
            id,
            workspaceId,
            status: { in: ['REQUESTED', 'SUBMITTED'] },
            proofObjectId: previous.proofObjectId,
          },
          data: {
            proofObjectId: stored.objectId,
            proofContentType: contentType,
            proofFileName: stored.originalName,
          },
        });
        if (count === 0) throw notEditable();
        const current = await tx.payment.findUniqueOrThrow({ where: { id }, include: WITH_PLAN });
        await this.recordAudit(tx, principal, current, 'payment.proof_attached');
        return current;
      });
      if (previous.proofObjectId) await discard(previous.proofObjectId);
      return toPaymentDto(updated);
    } catch (error) {
      await discard(stored.objectId);
      throw error;
    }
  }

  async readProof(workspaceId: string | null, id: string): Promise<FileResponse> {
    const payment = await this.find(workspaceId, id);
    const { proofObjectId, proofContentType, proofFileName } = payment;
    if (!proofObjectId || !proofContentType) throw AppError.notFound('No proof of payment');
    const ref = {
      workspaceId: payment.workspaceId,
      area: 'payments' as const,
      objectId: proofObjectId,
    };
    return {
      body: await this.storage.getForWorkspace(ref, payment.workspaceId),
      contentType: proofContentType,
      fileName: proofFileName ?? 'proof',
    };
  }

  private async find(workspaceId: string | null, id: string): Promise<PaymentRow> {
    const payment = await this.prisma.client.payment.findFirst({
      where: { id, ...(workspaceId === null ? {} : { workspaceId }) },
      include: WITH_PLAN,
    });
    if (!payment) throw AppError.notFound('Payment not found');
    return payment;
  }

  // ------------------------------------------------------------------ operator

  async listForOperator(query: PageQuery & { status?: PaymentStatus | undefined }) {
    const rows = await this.prisma.client.payment.findMany({
      where: { ...(query.status ? { status: query.status } : {}), ...afterCursor(query.cursor) },
      include: WITH_PLAN,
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
        where: { id, status: 'SUBMITTED' },
        data: { status: 'APPROVED', decidedAt: now, decidedByUserId: operator.userId },
      });
      const current = await tx.payment.findUnique({ where: { id }, include: WITH_PLAN });
      if (!current) throw AppError.notFound('Payment not found');
      if (count === 0) {
        if (current.status === 'APPROVED') return { payment: current, changed: false };
        throw this.notDecidable(current);
      }
      const transaction =
        current.purpose === 'TOPUP'
          ? await this.creditTopup(tx, current, operator, now)
          : await this.subscriptions.activate(tx, current, operator, now, invoiceNumber(current));
      const approved = await tx.payment.update({
        where: { id },
        data: { ledgerTransactionId: transaction.id },
        include: WITH_PLAN,
      });
      await this.recordAudit(tx, operator, approved, 'payment.approved');
      return { payment: approved, changed: true };
    });
    if (changed) {
      await this.announce(
        { type: 'payment.approved', workspaceId: payment.workspaceId, paymentId: payment.id },
        payment,
      );
      if (payment.subscriptionId) {
        await this.subscriptions.announce({
          type: 'subscription.activated',
          workspaceId: payment.workspaceId,
          subscriptionId: payment.subscriptionId,
        });
      }
    }
    return this.toAdminDto(payment);
  }

  private async creditTopup(
    tx: Tx,
    payment: PaymentRow,
    operator: SessionPrincipal,
    now: Date,
  ): Promise<LedgerTransaction> {
    const { wallets } = await this.ledger.lockOpenWallet(tx, payment.workspaceId);
    const { transaction } = await this.credits.credit(tx, wallets, {
      workspaceId: payment.workspaceId,
      amount: payment.creditAmount,
      lot: 'PAID',
      idempotencyKey: `payment:${payment.id}`,
      at: now,
      externalReference: payment.bankReference,
      original: {
        amount: payment.amountToman,
        currency: 'TOMAN',
        tomanPerUsd: payment.tomanPerUsd,
      },
      actorUserId: operator.userId,
      note: invoiceNumber(payment),
      metadata: { paymentId: payment.id },
    });
    return transaction;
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
      const current = await tx.payment.findUnique({ where: { id }, include: WITH_PLAN });
      if (!current) throw AppError.notFound('Payment not found');
      if (count === 1) {
        if (current.subscriptionId) {
          await this.subscriptions.paymentRejected(tx, current.subscriptionId, this.clock.now());
        }
        await this.recordAudit(tx, operator, current, 'payment.rejected');
      } else if (current.status !== 'REJECTED') throw this.notDecidable(current);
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

  private notDecidable(payment: PaymentRow): AppError {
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
    tx: Tx,
    principal: SessionPrincipal,
    payment: PaymentRow,
    action: string,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: payment.workspaceId,
        action,
        targetType: 'payment',
        targetId: payment.id,
        metadata: {
          invoiceNumber: invoiceNumber(payment),
          amountToman: payment.amountToman.toString(),
          purpose: payment.purpose,
          valueUsd: formatNanoUsd(payment.creditAmount),
          bankReference: payment.bankReference,
          ledgerTransactionId: payment.ledgerTransactionId,
        },
      },
      { transaction: tx },
    );
  }

  /** After commit. No financial state depends on delivery, so failures are logged, not thrown. */
  private async announce(
    event: DomainEvent & { paymentId: string },
    payment: PaymentRow,
  ): Promise<void> {
    const notification: NotificationInput = {
      workspaceId: payment.workspaceId,
      userId: null,
      kind: event.type,
      params: {
        invoiceNumber: invoiceNumber(payment),
        creditUsd: formatNanoUsd(walletCredit(payment)),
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

  private async toAdminDto(payment: PaymentRow): Promise<AdminPaymentDto> {
    const [dto] = await this.toAdminDtos([payment]);
    if (!dto) throw new Error('payment mapping failed');
    return dto;
  }

  private async toAdminDtos(payments: PaymentRow[]): Promise<AdminPaymentDto[]> {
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

const isEditable = (payment: Payment) =>
  payment.status === 'REQUESTED' || payment.status === 'SUBMITTED';

function notEditable(): AppError {
  return AppError.conflict('PAYMENT_NOT_EDITABLE', 'The payment can no longer be changed');
}

/** Derived from two immutable columns, so it never changes. */
export function invoiceNumber(payment: Pick<Payment, 'createdAt' | 'invoiceSequence'>): string {
  const year = String(payment.createdAt.getUTCFullYear());
  return `MUX-${year}-${payment.invoiceSequence.toString().padStart(6, '0')}`;
}

/** What approval adds to the wallet. */
function walletCredit(payment: PaymentRow): NanoUsd {
  return payment.purpose === 'TOPUP'
    ? payment.creditAmount
    : (payment.planVersion?.apiCreditGrant ?? 0n);
}

export function toPaymentDto(payment: PaymentRow): PaymentDto {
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
    creditUsd: formatNanoUsd(walletCredit(payment)),
    valueUsd: formatNanoUsd(payment.creditAmount),
    bankReference: payment.bankReference,
    hasProof: payment.proofObjectId !== null,
    rejectionReason: payment.rejectionReason,
    subscriptionId: payment.subscriptionId,
  };
}
