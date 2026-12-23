// BillingPort. Wallet funding is authorized here; subscription funding is delegated and never
// falls back to the wallet. Settle and release work on the reservation, whatever funds it.
import { Inject, Injectable } from '@nestjs/common';
import {
  BillingError,
  ENTITLEMENT_PORT,
  type Authorization,
  type AuthorizeInput,
  type BillingPort,
  type EntitlementPort,
  type NanoUsd,
  type SettleInput,
  type Settlement,
  type WorkspaceCredit,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { BudgetsService } from '../budgets/budgets.service.ts';
import { inTransaction, isUniqueViolation, type Tx } from '../database.ts';
import { available, reserved } from '../ledger/accounts.ts';
import { CreditService } from '../ledger/credit.service.ts';
import { assertOpen, LedgerService } from '../ledger/ledger.service.ts';
import { WalletClosingService } from '../ledger/wallet-closing.service.ts';
import { QuoteService, requestIdConflict, toAuthorization } from './quote.service.ts';
import { ReservationsService } from './reservations.service.ts';

@Injectable()
export class BillingService implements BillingPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly budgets: BudgetsService,
    private readonly quotes: QuoteService,
    private readonly reservations: ReservationsService,
    private readonly closing: WalletClosingService,
    @Inject(ENTITLEMENT_PORT) private readonly entitlements: EntitlementPort,
  ) {}

  async authorize(input: AuthorizeInput): Promise<Authorization> {
    if (input.funding === 'subscription') return this.entitlements.authorize(input);

    const prepared = await this.quotes.prepare(input);
    const { spender, maximum, now } = prepared;
    const { workspaceId } = spender;
    const keyLimit = await this.budgets.keyLimit(spender);
    try {
      return await inTransaction(this.prisma.client, async (tx) => {
        const { wallets, wallet } = await this.ledger.lockWallet(tx, workspaceId);
        const existing = await tx.reservation.findUnique({ where: { requestId: input.requestId } });
        if (existing) return this.quotes.repeated(tx, existing, prepared, 'WALLET');

        assertOpen(wallets);
        await this.credits.expireLots(tx, wallets, workspaceId, now);
        const budgetIds = await this.budgets.hold(tx, spender, maximum, keyLimit, now);
        if (wallet.available < maximum) {
          throw new BillingError(
            'INSUFFICIENT_CREDIT',
            'Insufficient credit in the workspace wallet',
          );
        }
        const reservation = await this.quotes.createReservation(tx, prepared, {
          funding: 'WALLET',
          budgetIds,
          allowanceMeterId: null,
        });
        if (maximum > 0n) {
          await this.ledger.post(tx, wallets, {
            type: 'RESERVE',
            workspaceId,
            idempotencyKey: `reservation:${reservation.id}:open`,
            legs: [{ from: available(workspaceId), to: reserved(workspaceId), amount: maximum }],
            at: now,
            relatedRequestId: input.requestId,
            actorUserId: spender.userId,
            actorApiKeyId: spender.apiKeyId,
          });
        }
        return toAuthorization(reservation, prepared.price.unitPrices);
      });
    } catch (error) {
      // Two workspaces racing on one request ID do not share a wallet lock.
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

  async getWorkspaceCredit(workspaceIds: string[]): Promise<Map<string, WorkspaceCredit>> {
    const rows = await this.prisma.client.walletBalance.findMany({
      where: { workspaceId: { in: workspaceIds } },
    });
    const credit = new Map(workspaceIds.map((id) => [id, { available: 0n, reserved: 0n }]));
    for (const row of rows) {
      credit.set(row.workspaceId, { available: row.available, reserved: row.reserved });
    }
    return credit;
  }

  closeWallet(workspaceId: string, options: { transaction: unknown }): Promise<WorkspaceCredit> {
    // The contract cannot name Prisma types.
    return this.closing.closeIn(options.transaction as Tx, workspaceId);
  }

  estimateCost(input: Omit<AuthorizeInput, 'requestId'>): Promise<NanoUsd> {
    return this.quotes.maximum(input);
  }
}
