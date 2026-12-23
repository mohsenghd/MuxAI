// Operator corrections. Each one is a new ledger transaction that references the original;
// nothing is ever edited. Only credit that is still unspent can be taken back.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  formatNanoUsd,
  type AuditPort,
  type Clock,
  type NanoUsd,
  type SessionPrincipal,
} from '@muxai/contracts';
import { straightLineEarned } from '@muxai/billing';
import type { LedgerTransaction, Payment } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction, type Tx } from '../database.ts';
import { available, platform } from '../ledger/accounts.ts';
import { BudgetsService } from '../budgets/budgets.service.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { LedgerService, totalOf } from '../ledger/ledger.service.ts';

export interface Correction {
  amount: NanoUsd;
  reason: string;
  idempotencyKey: string;
}

export interface AdjustmentInput extends Correction {
  workspaceId: string;
  direction: 'CREDIT' | 'DEBIT';
  lotKind: 'PAID' | 'PROMO';
  relatedTransactionId?: string | undefined;
}

/** Promotional credit returned by a usage refund: its original expiry is no longer known. */
const RETURNED_PROMO_DAYS = 30;

@Injectable()
export class CorrectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly budgets: BudgetsService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  // ------------------------------------------------------------------ adjustments

  adjust(operator: SessionPrincipal, input: AdjustmentInput): Promise<LedgerTransaction> {
    const { workspaceId, amount } = input;
    const credit = input.direction === 'CREDIT';
    const wallet = available(workspaceId);
    const adjustments = platform('ADJUSTMENTS');
    return inTransaction(this.prisma.client, async (tx) => {
      const { wallets } = await this.ledger.lockWallet(tx, workspaceId);
      if (input.relatedTransactionId)
        await this.original(tx, input.relatedTransactionId, workspaceId);
      const now = this.clock.now();
      const { transaction, created } = await this.ledger.post(tx, wallets, {
        type: 'ADJUSTMENT',
        workspaceId,
        idempotencyKey: `adjustment:${input.idempotencyKey}`,
        legs: [{ from: credit ? adjustments : wallet, to: credit ? wallet : adjustments, amount }],
        at: now,
        relatedTransactionId: input.relatedTransactionId ?? null,
        actorUserId: operator.userId,
        metadata: { reason: input.reason },
      });
      if (!created) return transaction;
      if (credit) {
        await this.credits.openLot(tx, {
          workspaceId,
          kind: input.lotKind,
          amount,
          expiresAt: null,
          sourceTransactionId: transaction.id,
          at: now,
        });
      } else {
        await this.credits.consumeLots(tx, workspaceId, amount);
      }
      await this.record(tx, operator, transaction, 'credit.adjusted', input, {
        direction: input.direction,
      });
      return transaction;
    });
  }

  // ------------------------------------------------------------------ reversals

  /** Take back what is still unspent of a payment, grant or transfer. */
  reverse(
    operator: SessionPrincipal,
    transactionId: string,
    input: Omit<Correction, 'amount'> & { amount?: NanoUsd | undefined },
  ): Promise<LedgerTransaction> {
    return inTransaction(this.prisma.client, async (tx) => {
      const original = await this.original(tx, transactionId);
      const { type, workspaceId, counterpartyWorkspaceId } = original;
      const holder = type === 'TRANSFER' ? counterpartyWorkspaceId : workspaceId;
      if (!holder || !['PAYMENT', 'GRANT', 'TRANSFER'].includes(type)) {
        throw AppError.conflict(
          'NOT_REVERSIBLE',
          'Only payments, grants and transfers can be reversed',
          {
            available: formatNanoUsd(0n),
          },
        );
      }
      const receiver = type === 'TRANSFER' ? workspaceId : null;
      const wallets = await this.ledger.lockWallets(tx, receiver ? [holder, receiver] : [holder]);
      const idempotencyKey = `reversal:${input.idempotencyKey}`;
      const repeated = await this.ledger.findPosted(tx, {
        idempotencyKey,
        type: 'REVERSAL',
        matches: (row) =>
          row.relatedTransactionId === original.id &&
          (input.amount === undefined || totalOf(row) === input.amount),
      });
      if (repeated) return repeated;

      const { lots, unspent } = await this.unspent(
        tx,
        wallets.get(holder)?.available ?? 0n,
        holder,
        original.id,
      );
      const amount = input.amount ?? unspent;
      if (amount === 0n || amount > unspent) {
        throw AppError.conflict('NOT_REVERSIBLE', 'The credit has been spent or is reserved', {
          available: formatNanoUsd(unspent),
        });
      }
      const now = this.clock.now();
      const to = receiver
        ? available(receiver)
        : platform(type === 'PAYMENT' ? 'EXTERNAL_PAYMENTS' : 'PROMO_FUNDING');
      const { transaction } = await this.ledger.post(tx, wallets, {
        type: 'REVERSAL',
        workspaceId: holder,
        ...(receiver ? { counterpartyWorkspaceId: receiver } : {}),
        idempotencyKey,
        legs: [{ from: available(holder), to, amount }],
        at: now,
        relatedTransactionId: original.id,
        actorUserId: operator.userId,
        metadata: { reason: input.reason },
      });
      const taken = await this.credits.takeFrom(tx, lots, amount);
      if (receiver) {
        for (const part of taken) {
          await this.credits.openLot(tx, {
            ...part,
            workspaceId: receiver,
            sourceTransactionId: transaction.id,
            at: now,
          });
        }
      }
      await this.record(tx, operator, transaction, 'credit.reversed', { ...input, amount }, {});
      return transaction;
    });
  }

  // ------------------------------------------------------------------ refunds

  async refundPayment(
    operator: SessionPrincipal,
    paymentId: string,
    input: Correction,
  ): Promise<LedgerTransaction> {
    const payment = await this.prisma.client.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw AppError.notFound('Payment not found');
    const originalId = payment.ledgerTransactionId;
    if (payment.status !== 'APPROVED' || !originalId) throw notRefundable(0n);
    return inTransaction(this.prisma.client, (tx) =>
      payment.purpose === 'TOPUP'
        ? this.refundTopup(tx, operator, payment, originalId, input)
        : this.refundSubscription(tx, operator, payment, originalId, input),
    );
  }

  private async refundTopup(
    tx: Tx,
    operator: SessionPrincipal,
    payment: Payment,
    originalId: string,
    input: Correction,
  ): Promise<LedgerTransaction> {
    const { workspaceId } = payment;
    const { wallets, wallet } = await this.ledger.lockWallet(tx, workspaceId);
    const repeated = await this.findRefund(tx, originalId, input);
    if (repeated) return repeated;
    const { lots, unspent } = await this.unspent(tx, wallet.available, workspaceId, originalId);
    if (input.amount > unspent) throw notRefundable(unspent);
    const { transaction } = await this.ledger.post(tx, wallets, {
      type: 'REFUND',
      workspaceId,
      idempotencyKey: `refund:${input.idempotencyKey}`,
      legs: [
        { from: available(workspaceId), to: platform('EXTERNAL_PAYMENTS'), amount: input.amount },
      ],
      at: this.clock.now(),
      relatedTransactionId: originalId,
      externalReference: payment.bankReference,
      actorUserId: operator.userId,
      metadata: { reason: input.reason, paymentId: payment.id },
    });
    await this.credits.takeFrom(tx, lots, input.amount);
    await this.record(tx, operator, transaction, 'payment.refunded', input, {
      paymentId: payment.id,
    });
    return transaction;
  }

  /** Unused time of a subscription that an operator has ended. */
  private async refundSubscription(
    tx: Tx,
    operator: SessionPrincipal,
    payment: Payment,
    originalId: string,
    input: Correction,
  ): Promise<LedgerTransaction> {
    await tx.$queryRaw`SELECT id FROM subscription_terms WHERE payment_id = ${payment.id} FOR UPDATE`;
    const term = await tx.subscriptionTerm.findUnique({ where: { paymentId: payment.id } });
    const repeated = await this.findRefund(tx, originalId, input);
    if (repeated) return repeated;
    if (!term?.cancelledAt) throw notRefundable(0n);
    const earlier = await tx.ledgerTransaction.findMany({
      where: { relatedTransactionId: originalId, type: 'REFUND' },
      include: { legs: true },
    });
    const refunded = earlier.reduce((sum, row) => sum + totalOf(row), 0n);
    const refundable = term.amount - straightLineEarned(term, term.cancelledAt) - refunded;
    if (input.amount > refundable) throw notRefundable(refundable);
    const { transaction } = await this.ledger.post(tx, new Map(), {
      type: 'REFUND',
      workspaceId: payment.workspaceId,
      idempotencyKey: `refund:${input.idempotencyKey}`,
      legs: [
        {
          from: platform('SUBSCRIPTION_DEFERRED'),
          to: platform('EXTERNAL_PAYMENTS'),
          amount: input.amount,
        },
      ],
      at: this.clock.now(),
      relatedTransactionId: originalId,
      externalReference: payment.bankReference,
      actorUserId: operator.userId,
      metadata: {
        reason: input.reason,
        paymentId: payment.id,
        subscriptionId: term.subscriptionId,
      },
    });
    await this.record(tx, operator, transaction, 'payment.refunded', input, {
      paymentId: payment.id,
    });
    return transaction;
  }

  /** Give a metered charge back to the wallet, paid credit first. */
  async refundUsage(
    operator: SessionPrincipal,
    usageRecordId: string,
    input: Correction,
  ): Promise<LedgerTransaction> {
    const found = await this.prisma.client.usageRecord.findUnique({ where: { id: usageRecordId } });
    if (!found) throw AppError.notFound('Usage record not found');
    const { workspaceId } = found;
    return inTransaction(this.prisma.client, async (tx) => {
      const { wallets } = await this.ledger.lockWallet(tx, workspaceId);
      const settled = await tx.ledgerTransaction.findFirst({
        where: { relatedRequestId: found.requestId, type: 'SETTLE' },
        orderBy: { createdAt: 'asc' },
      });
      if (!settled) throw notRefundable(0n);
      const repeated = await this.findRefund(tx, settled.id, input);
      if (repeated) return repeated;
      const record = await tx.usageRecord.findUniqueOrThrow({ where: { id: usageRecordId } });
      const refundable = record.charged - record.refunded;
      if (input.amount > refundable) throw notRefundable(refundable);

      const now = this.clock.now();
      const { transaction } = await this.ledger.post(tx, wallets, {
        type: 'REFUND',
        workspaceId,
        idempotencyKey: `refund:${input.idempotencyKey}`,
        legs: [
          { from: platform('REVENUE_USAGE'), to: available(workspaceId), amount: input.amount },
        ],
        at: now,
        relatedRequestId: record.requestId,
        relatedTransactionId: settled.id,
        actorUserId: operator.userId,
        metadata: { reason: input.reason, usageRecordId },
      });
      const paidLeft = record.chargedPaid - record.refundedPaid;
      const paid = input.amount < paidLeft ? input.amount : paidLeft;
      const promo = input.amount - paid;
      const lot = { workspaceId, sourceTransactionId: transaction.id, at: now };
      if (paid > 0n)
        await this.credits.openLot(tx, { ...lot, kind: 'PAID', amount: paid, expiresAt: null });
      if (promo > 0n) {
        const expiresAt = new Date(now.getTime() + RETURNED_PROMO_DAYS * 86_400_000);
        await this.credits.openLot(tx, { ...lot, kind: 'PROMO', amount: promo, expiresAt });
      }
      await this.budgets.refund(tx, record, input.amount, now);
      await tx.usageRecord.update({
        where: { id: usageRecordId },
        data: {
          refunded: record.refunded + input.amount,
          refundedPaid: record.refundedPaid + paid,
        },
      });
      await this.record(tx, operator, transaction, 'usage.refunded', input, { usageRecordId });
      return transaction;
    });
  }

  // ------------------------------------------------------------------ helpers

  private findRefund(
    tx: Tx,
    originalId: string,
    input: Correction,
  ): Promise<LedgerTransaction | null> {
    return this.ledger.findPosted(tx, {
      idempotencyKey: `refund:${input.idempotencyKey}`,
      type: 'REFUND',
      matches: (row) => row.relatedTransactionId === originalId && totalOf(row) === input.amount,
    });
  }

  /** Credit from one source transaction that is neither spent nor needed by an open hold. */
  private async unspent(
    tx: Tx,
    balance: NanoUsd,
    workspaceId: string,
    sourceTransactionId: string,
  ) {
    const lots = (await this.credits.openLots(tx, workspaceId)).filter(
      (lot) => lot.sourceTransactionId === sourceTransactionId,
    );
    const remaining = lots.reduce((sum, lot) => sum + lot.remaining, 0n);
    return { lots, unspent: remaining < balance ? remaining : balance };
  }

  private async original(tx: Tx, id: string, workspaceId?: string): Promise<LedgerTransaction> {
    const row = await tx.ledgerTransaction.findUnique({ where: { id } });
    if (!row || (workspaceId !== undefined && row.workspaceId !== workspaceId)) {
      throw AppError.notFound('Transaction not found');
    }
    return row;
  }

  private record(
    tx: Tx,
    principal: SessionPrincipal,
    transaction: LedgerTransaction,
    action: string,
    input: Correction,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.record(
      {
        principal,
        workspaceId: transaction.workspaceId,
        action,
        targetType: 'ledger_transaction',
        targetId: transaction.id,
        metadata: {
          amount: formatNanoUsd(input.amount),
          reason: input.reason,
          relatedTransactionId: transaction.relatedTransactionId,
          ...metadata,
        },
      },
      { transaction: tx },
    );
  }
}

function notRefundable(refundable: NanoUsd): AppError {
  return AppError.conflict('NOT_REFUNDABLE', 'The amount cannot be refunded', {
    refundable: formatNanoUsd(refundable),
  });
}
