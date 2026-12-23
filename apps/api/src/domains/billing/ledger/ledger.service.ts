// The only code that writes ledger rows or wallet balances.
//
// A balance change is one database transaction: lock the wallet rows, insert the ledger
// transaction and its legs, update the cached balances. Callers open the transaction, take the
// locks with `lockWallets` and pass the locked wallets to `post`.
import { Injectable } from '@nestjs/common';
import { AppError, BillingError, type NanoUsd } from '@muxai/contracts';
import type {
  BillingCurrency,
  LedgerLeg,
  LedgerTransaction,
  LedgerTransactionKind,
  Prisma,
} from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';
import { configuredThresholds, thresholdReached } from '../alerts/thresholds.ts';
import type { Tx } from '../database.ts';
import { accountId, type AccountRef } from './accounts.ts';

/** A wallet row held under FOR UPDATE. `post` keeps the figures current. */
export interface LockedWallet {
  workspaceId: string;
  available: NanoUsd;
  reserved: NanoUsd;
  /** Credit right after the last funding; `null` = no funding since alerts exist. */
  alertBaseline: NanoUsd | null;
  alertLevel: number;
  /** Set when the workspace was deleted. */
  closedAt: Date | null;
}
export type LockedWallets = Map<string, LockedWallet>;

export interface Leg {
  from: AccountRef;
  to: AccountRef;
  amount: NanoUsd;
}

export interface Posting {
  type: LedgerTransactionKind;
  workspaceId: string | null;
  counterpartyWorkspaceId?: string;
  idempotencyKey: string;
  legs: Leg[];
  at: Date;
  externalReference?: string | null;
  relatedRequestId?: string | null;
  relatedTransactionId?: string | null;
  original?: { amount: bigint; currency: BillingCurrency; tomanPerUsd: bigint };
  actorUserId?: string | null;
  actorApiKeyId?: string | null;
  note?: string | null;
  metadata?: Prisma.InputJsonObject;
}

export interface PostResult {
  transaction: LedgerTransaction;
  /** false = the idempotency key was already posted; nothing changed. */
  created: boolean;
}

export type PostedTransaction = LedgerTransaction & { legs: LedgerLeg[] };

export const totalOf = (row: PostedTransaction): NanoUsd =>
  row.legs.reduce((sum, leg) => sum + leg.amount, 0n);

function idempotencyConflict(): AppError {
  return AppError.conflict(
    'IDEMPOTENCY_KEY_REUSED',
    'This idempotency key was already used for a different operation',
  );
}

/**
 * For everything that brings new money or new commitments. Settling, releasing and operator
 * corrections stay possible on a closed wallet.
 */
export function assertOpen(wallets: LockedWallets): void {
  for (const wallet of wallets.values()) {
    if (wallet.closedAt) {
      throw new BillingError('WORKSPACE_SUSPENDED', 'The workspace was deleted', {
        workspaceId: wallet.workspaceId,
        deleted: true,
      });
    }
  }
}

@Injectable()
export class LedgerService {
  constructor(private readonly prisma: PrismaService) {}

  /** Lock wallet rows in a fixed order (no deadlocks), creating missing wallets. */
  async lockWallets(tx: Tx, workspaceIds: string[]): Promise<LockedWallets> {
    const ids = [...new Set(workspaceIds)].sort();
    const select = () => tx.$queryRaw<LockedWallet[]>`
      SELECT workspace_id AS "workspaceId", available, reserved,
             alert_baseline AS "alertBaseline", alert_level AS "alertLevel",
             closed_at AS "closedAt"
      FROM wallet_balances
      WHERE workspace_id = ANY(${ids})
      ORDER BY workspace_id
      FOR UPDATE`;
    let rows = await select();
    if (rows.length < ids.length) {
      await tx.walletBalance.createMany({
        data: ids.map((workspaceId) => ({ workspaceId })),
        skipDuplicates: true,
      });
      await tx.ledgerAccount.createMany({
        data: ids.flatMap((workspaceId) => [
          {
            id: accountId({ wallet: workspaceId, bucket: 'available' }),
            kind: 'WALLET_AVAILABLE' as const,
            workspaceId,
          },
          {
            id: accountId({ wallet: workspaceId, bucket: 'reserved' }),
            kind: 'WALLET_RESERVED' as const,
            workspaceId,
          },
        ]),
        skipDuplicates: true,
      });
      rows = await select();
    }
    return new Map(rows.map((row) => [row.workspaceId, row]));
  }

  async lockWallet(
    tx: Tx,
    workspaceId: string,
  ): Promise<{ wallets: LockedWallets; wallet: LockedWallet }> {
    const wallets = await this.lockWallets(tx, [workspaceId]);
    const wallet = wallets.get(workspaceId);
    if (!wallet) throw new Error('wallet row missing after creation');
    return { wallets, wallet };
  }

  /** Like `lockWallet`, for operations that a closed wallet refuses. */
  async lockOpenWallet(tx: Tx, workspaceId: string) {
    const locked = await this.lockWallet(tx, workspaceId);
    assertOpen(locked.wallets);
    return locked;
  }

  async post(tx: Tx, wallets: LockedWallets, posting: Posting): Promise<PostResult> {
    if (posting.legs.length === 0) throw new Error('a ledger transaction needs at least one leg');
    const deltas = new Map<string, { available: bigint; reserved: bigint }>();
    const apply = (ref: AccountRef, amount: bigint) => {
      if ('platform' in ref) return;
      if (!wallets.has(ref.wallet)) throw new Error('posting to a wallet that is not locked');
      const delta = deltas.get(ref.wallet) ?? { available: 0n, reserved: 0n };
      delta[ref.bucket] += amount;
      deltas.set(ref.wallet, delta);
    };
    for (const leg of posting.legs) {
      if (leg.amount <= 0n) throw new Error('ledger leg amounts must be positive');
      apply(leg.from, -leg.amount);
      apply(leg.to, leg.amount);
    }

    // ON CONFLICT DO NOTHING waits for a concurrent transaction holding the same key.
    const inserted = await tx.ledgerTransaction.createManyAndReturn({
      data: [
        {
          type: posting.type,
          workspaceId: posting.workspaceId,
          counterpartyWorkspaceId: posting.counterpartyWorkspaceId ?? null,
          idempotencyKey: posting.idempotencyKey,
          externalReference: posting.externalReference ?? null,
          relatedRequestId: posting.relatedRequestId ?? null,
          relatedTransactionId: posting.relatedTransactionId ?? null,
          originalAmount: posting.original?.amount ?? null,
          originalCurrency: posting.original?.currency ?? null,
          tomanPerUsd: posting.original?.tomanPerUsd ?? null,
          actorUserId: posting.actorUserId ?? null,
          actorApiKeyId: posting.actorApiKeyId ?? null,
          note: posting.note ?? null,
          ...(posting.metadata ? { metadata: posting.metadata } : {}),
          createdAt: posting.at,
        },
      ],
      skipDuplicates: true,
    });
    const transaction = inserted[0];
    if (!transaction) return this.existing(tx, posting);

    for (const [workspaceId, delta] of deltas) {
      const wallet = wallets.get(workspaceId);
      if (!wallet) throw new Error('posting to a wallet that is not locked');
      const next = {
        available: wallet.available + delta.available,
        reserved: wallet.reserved + delta.reserved,
      };
      if (next.available < 0n) {
        throw new BillingError(
          'INSUFFICIENT_CREDIT',
          'Insufficient credit in the workspace wallet',
        );
      }
      if (next.reserved < 0n) throw new Error('reserved balance would become negative');
      const alert = await this.watchBalance(tx, wallet, next, posting);
      await tx.walletBalance.update({ where: { workspaceId }, data: { ...next, ...alert } });
      Object.assign(wallet, next, alert);
    }
    await tx.ledgerLeg.createMany({
      data: posting.legs.map((leg, position) => ({
        transactionId: transaction.id,
        position,
        fromAccountId: accountId(leg.from),
        toAccountId: accountId(leg.to),
        amount: leg.amount,
      })),
    });
    return { transaction, created: true };
  }

  /**
   * Low-balance alerts. New funding starts a cycle; spending that crosses a threshold for the
   * first time in the cycle writes one alert, for the highest threshold it crossed. A hold moves
   * credit inside the wallet and counts only when it is charged.
   */
  private async watchBalance(
    tx: Tx,
    wallet: LockedWallet,
    next: { available: NanoUsd; reserved: NanoUsd },
    posting: Posting,
  ): Promise<{ alertBaseline?: NanoUsd; alertLevel?: number }> {
    const before = wallet.available + wallet.reserved;
    const after = next.available + next.reserved;
    if (after === before || wallet.closedAt) return {};
    if (after > before) {
      // Usage given back is not new funding.
      return posting.type === 'REFUND' ? {} : { alertBaseline: after, alertLevel: 0 };
    }
    const total = wallet.alertBaseline ?? before;
    const used = total - after;
    const level = thresholdReached(used, total, (await configuredThresholds(tx)).wallet);
    if (level <= wallet.alertLevel) return { alertBaseline: total };
    await tx.billingAlert.create({
      data: {
        workspaceId: wallet.workspaceId,
        kind: 'WALLET_BALANCE',
        thresholdPercent: level,
        total,
        used,
        createdAt: posting.at,
      },
    });
    return { alertBaseline: total, alertLevel: level };
  }

  /**
   * The transaction already posted under this key, for operations whose own checks would fail on
   * a repeat (the credit has moved by then). Call it after taking the wallet locks.
   */
  async findPosted(
    tx: Tx,
    expected: Pick<Posting, 'idempotencyKey' | 'type'> & {
      matches: (row: PostedTransaction) => boolean;
    },
  ): Promise<LedgerTransaction | null> {
    const row = await tx.ledgerTransaction.findUnique({
      where: { idempotencyKey: expected.idempotencyKey },
      include: { legs: true },
    });
    if (!row) return null;
    if (row.type !== expected.type || !expected.matches(row)) throw idempotencyConflict();
    return row;
  }

  /** A repeated key returns the original; the same key with different content is refused. */
  private async existing(tx: Tx, posting: Posting): Promise<PostResult> {
    const { legs, ...transaction } = await tx.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey: posting.idempotencyKey },
      include: { legs: { orderBy: { position: 'asc' } } },
    });
    const same =
      transaction.type === posting.type &&
      transaction.workspaceId === posting.workspaceId &&
      legs.length === posting.legs.length &&
      legs.every((leg, i) => {
        const wanted = posting.legs[i];
        return (
          wanted !== undefined &&
          leg.amount === wanted.amount &&
          leg.fromAccountId === accountId(wanted.from) &&
          leg.toAccountId === accountId(wanted.to)
        );
      });
    if (!same) throw idempotencyConflict();
    return { transaction, created: false };
  }

  /** Balance derived from the legs alone. */
  async accountBalance(ref: AccountRef): Promise<NanoUsd> {
    const id = accountId(ref);
    const [into, out] = await this.prisma.client.$transaction([
      this.prisma.client.ledgerLeg.aggregate({
        where: { toAccountId: id },
        _sum: { amount: true },
      }),
      this.prisma.client.ledgerLeg.aggregate({
        where: { fromAccountId: id },
        _sum: { amount: true },
      }),
    ]);
    return (into._sum.amount ?? 0n) - (out._sum.amount ?? 0n);
  }
}
