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

export interface OpenLot {
  id: string;
  kind: CreditLotKind;
  remaining: bigint;
  expiresAt: Date | null;
  sourceTransactionId: string;
}

export interface TakenCredit {
  kind: CreditLotKind;
  amount: NanoUsd;
  expiresAt: Date | null;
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
      await this.openLot(tx, {
        workspaceId: input.workspaceId,
        kind: lot,
        amount,
        expiresAt: expiresAt ?? null,
        sourceTransactionId: result.transaction.id,
        at: input.at,
      });
    }
    return result;
  }

  /** Trial or promotional credit. Not a deposit and never reported as one. */
  async grant(principal: Principal | null, input: GrantInput): Promise<LedgerTransaction> {
    if (input.amount <= 0n) throw AppError.badRequest('INVALID_AMOUNT', 'Amount must be positive');
    if (input.expiresAt && input.expiresAt <= this.clock.now()) {
      throw AppError.badRequest('VALIDATION_ERROR', 'The expiry must be in the future');
    }
    return inTransaction(this.prisma.client, async (tx) => {
      const { wallets } = await this.ledger.lockOpenWallet(tx, input.workspaceId);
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
        await this.audit.record(
          {
            principal,
            workspaceId: input.workspaceId,
            action: 'credit.granted',
            targetType: 'ledger_transaction',
            targetId: transaction.id,
            metadata: { kind: input.kind, amountNanoUsd: input.amount.toString() },
          },
          { transaction: tx },
        );
      }
      return transaction;
    });
  }

  /**
   * Draw a charge or a debit from the lots: earliest expiry first, then TRIAL, PROMO, PAID.
   * The caller holds the wallet lock, which also serializes access to the wallet's lots.
   */
  async consumeLots(
    tx: Tx,
    workspaceId: string,
    amount: NanoUsd,
  ): Promise<{ paid: NanoUsd; promo: NanoUsd }> {
    const used = { paid: 0n, promo: 0n };
    if (amount === 0n) return used;
    for (const part of await this.takeFrom(tx, await this.openLots(tx, workspaceId), amount)) {
      used[part.kind === 'PAID' ? 'paid' : 'promo'] += part.amount;
    }
    return used;
  }

  /** Lots with credit left, in consumption order. */
  openLots(tx: Tx, workspaceId: string): Promise<OpenLot[]> {
    return tx.$queryRaw<OpenLot[]>`
      SELECT id, kind::text AS kind, remaining, expires_at AS "expiresAt",
             source_transaction_id AS "sourceTransactionId"
      FROM credit_lots
      WHERE workspace_id = ${workspaceId} AND remaining > 0
      ORDER BY expires_at ASC NULLS LAST,
               CASE kind::text WHEN 'TRIAL' THEN 0 WHEN 'PROMO' THEN 1 ELSE 2 END,
               created_at ASC, id ASC`;
  }

  /** Take exactly `amount` from the given lots, in order. */
  async takeFrom(tx: Tx, lots: OpenLot[], amount: NanoUsd): Promise<TakenCredit[]> {
    const taken: TakenCredit[] = [];
    let left = amount;
    for (const lot of lots) {
      if (left === 0n) break;
      const take = lot.remaining < left ? lot.remaining : left;
      await tx.creditLot.update({
        where: { id: lot.id },
        data: { remaining: { decrement: take } },
      });
      taken.push({ kind: lot.kind, amount: take, expiresAt: lot.expiresAt });
      left -= take;
    }
    if (left > 0n) throw new Error('credit lots do not cover the amount');
    return taken;
  }

  async openLot(
    tx: Tx,
    lot: { workspaceId: string; sourceTransactionId: string; at: Date } & TakenCredit,
  ): Promise<void> {
    await tx.creditLot.create({
      data: {
        workspaceId: lot.workspaceId,
        kind: lot.kind,
        originalAmount: lot.amount,
        remaining: lot.amount,
        expiresAt: lot.expiresAt,
        sourceTransactionId: lot.sourceTransactionId,
        createdAt: lot.at,
      },
    });
  }

  /**
   * Post expired credit to BREAKAGE. Holds are honoured: they draw on the earliest expiry first,
   * so that much of the expired credit stays until the holds close.
   */
  async expireLots(
    tx: Tx,
    wallets: LockedWallets,
    workspaceId: string,
    now: Date,
  ): Promise<NanoUsd> {
    const wallet = wallets.get(workspaceId);
    if (!wallet) throw new Error('expiring lots of a wallet that is not locked');
    const expired = (await this.openLots(tx, workspaceId)).filter(
      (lot) => lot.expiresAt !== null && lot.expiresAt <= now,
    );
    let held = wallet.reserved;
    let total = 0n;
    for (const lot of expired) {
      const kept = lot.remaining < held ? lot.remaining : held;
      held -= kept;
      const amount = lot.remaining - kept;
      if (amount === 0n) continue;
      await this.ledger.post(tx, wallets, {
        type: 'EXPIRY',
        workspaceId,
        // `remaining` only ever shrinks, so each partial expiry of a lot has its own key.
        idempotencyKey: `expiry:${lot.id}:${lot.remaining.toString()}`,
        legs: [{ from: available(workspaceId), to: platform('BREAKAGE'), amount }],
        at: now,
        relatedTransactionId: lot.sourceTransactionId,
      });
      await tx.creditLot.update({ where: { id: lot.id }, data: { remaining: kept } });
      total += amount;
    }
    return total;
  }

  /** Job: expire credit in every wallet that has some. Returns the number of wallets changed. */
  async expireAll(): Promise<number> {
    const now = this.clock.now();
    const due = await this.prisma.client.creditLot.findMany({
      where: { remaining: { gt: 0n }, expiresAt: { lte: now } },
      distinct: ['workspaceId'],
      select: { workspaceId: true },
    });
    let changed = 0;
    for (const { workspaceId } of due) {
      const amount = await inTransaction(this.prisma.client, async (tx) => {
        const { wallets } = await this.ledger.lockWallet(tx, workspaceId);
        return this.expireLots(tx, wallets, workspaceId, now);
      });
      if (amount > 0n) changed += 1;
    }
    return changed;
  }
}
