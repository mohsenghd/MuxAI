// Credit entering a wallet, and the lots that record which kind of credit is left.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  CLOCK,
  type AuditPort,
  type Clock,
  type NanoUsd,
  type Principal,
} from '@muxai/contracts';
import type { CreditLotKind, LedgerTransaction } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { inTransaction, type Tx } from '../database.ts';
import { available, platform } from './accounts.ts';
import {
  LedgerService,
  type LockedWallets,
  type PostResult,
  type Posting,
} from './ledger.service.ts';

export interface CreditInput extends Omit<Posting, 'legs' | 'type' | 'workspaceId'> {
  workspaceId: string;
  amount: NanoUsd;
  lot: CreditLotKind;
  expiresAt?: Date | null;
}

export interface GrantInput {
  workspaceId: string;
  amount: NanoUsd;
  kind: 'TRIAL' | 'PROMO';
  expiresAt?: Date | null;
  idempotencyKey: string;
  note?: string;
}

interface OpenLot {
  id: string;
  kind: CreditLotKind;
  remaining: bigint;
}

@Injectable()
export class CreditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
  ) {}

  /** Post a credit and open its lot. Idempotent on the key: a repeat opens no second lot. */
  async credit(tx: Tx, wallets: LockedWallets, input: CreditInput): Promise<PostResult> {
    const { amount, lot, expiresAt, ...posting } = input;
    const paid = lot === 'PAID';
    const result = await this.ledger.post(tx, wallets, {
      ...posting,
      type: paid ? 'PAYMENT' : 'GRANT',
      legs: [
        {
          from: platform(paid ? 'EXTERNAL_PAYMENTS' : 'PROMO_FUNDING'),
          to: available(input.workspaceId),
          amount,
        },
      ],
    });
    if (result.created) {
      await tx.creditLot.create({
        data: {
          workspaceId: input.workspaceId,
          kind: lot,
          originalAmount: amount,
          remaining: amount,
          expiresAt: expiresAt ?? null,
          sourceTransactionId: result.transaction.id,
          createdAt: input.at,
        },
      });
    }
    return result;
  }

  /** Trial or promotional credit. Not a deposit and never reported as one. */
  async grant(principal: Principal | null, input: GrantInput): Promise<LedgerTransaction> {
    if (input.amount <= 0n) throw AppError.badRequest('INVALID_AMOUNT', 'Amount must be positive');
    return inTransaction(this.prisma.client, async (tx) => {
      const { wallets } = await this.ledger.lockWallet(tx, input.workspaceId);
      const { transaction, created } = await this.credit(tx, wallets, {
        workspaceId: input.workspaceId,
        amount: input.amount,
        lot: input.kind,
        expiresAt: input.expiresAt ?? null,
        idempotencyKey: `grant:${input.idempotencyKey}`,
        at: this.clock.now(),
        actorUserId: principal?.kind === 'session' ? principal.userId : null,
        note: input.note ?? null,
      });
      if (created) {
        await this.audit.record({
          principal,
          workspaceId: input.workspaceId,
          action: 'credit.granted',
          targetType: 'ledger_transaction',
          targetId: transaction.id,
          metadata: { kind: input.kind, amountNanoUsd: input.amount.toString() },
        });
      }
      return transaction;
    });
  }

  /**
   * Draw a settled charge from the lots: earliest expiry first, then TRIAL, PROMO, PAID.
   * The caller holds the wallet lock, which also serializes access to the wallet's lots.
   */
  async consumeLots(
    tx: Tx,
    workspaceId: string,
    amount: NanoUsd,
  ): Promise<{ paid: NanoUsd; promo: NanoUsd }> {
    const used = { paid: 0n, promo: 0n };
    if (amount === 0n) return used;
    const lots = await tx.$queryRaw<OpenLot[]>`
      SELECT id, kind::text AS kind, remaining
      FROM credit_lots
      WHERE workspace_id = ${workspaceId} AND remaining > 0
      ORDER BY expires_at ASC NULLS LAST,
               CASE kind::text WHEN 'TRIAL' THEN 0 WHEN 'PROMO' THEN 1 ELSE 2 END,
               created_at ASC, id ASC`;
    let left = amount;
    for (const lot of lots) {
      if (left === 0n) break;
      const take = lot.remaining < left ? lot.remaining : left;
      await tx.creditLot.update({
        where: { id: lot.id },
        data: { remaining: { decrement: take } },
      });
      used[lot.kind === 'PAID' ? 'paid' : 'promo'] += take;
      left -= take;
    }
    if (left > 0n) throw new Error('credit lots do not cover the wallet balance');
    return used;
  }
}
