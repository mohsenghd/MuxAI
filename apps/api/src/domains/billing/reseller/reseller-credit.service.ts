// Reseller credit: one level, downward only, paid credit only. A transfer is an internal
// movement between two wallets and is never a sale.
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  AUDIT_PORT,
  BillingError,
  CLOCK,
  DIRECTORY_PORT,
  formatNanoUsd,
  parseNanoUsd,
  type AuditPort,
  type Clock,
  type CreateTransferRequest,
  type DirectoryPort,
  type NanoUsd,
  type PageQuery,
  type ResellerCreditDto,
  type ResellerCustomerUsageDto,
  type SessionPrincipal,
  type TransferDto,
  type WorkspaceSummary,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { afterCursor, inTransaction, NEWEST_FIRST, toPage } from '../database.ts';
import { accountId, available } from '../ledger/accounts.ts';
import { CreditService } from '../ledger/credit.service.ts';
import {
  assertOpen,
  LedgerService,
  totalOf,
  type PostedTransaction,
} from '../ledger/ledger.service.ts';
import { WalletReportsService } from '../reports/wallet-reports.service.ts';

@Injectable()
export class ResellerCreditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly credits: CreditService,
    private readonly reports: WalletReportsService,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async transfer(principal: SessionPrincipal, input: CreateTransferRequest): Promise<TransferDto> {
    const reseller = principal.workspaceId;
    const customer = await this.linkedCustomer(reseller, input.customerWorkspaceId);
    await this.assertMayTransfer(reseller, customer);
    const amount = parseNanoUsd(input.amount);
    if (amount <= 0n) throw AppError.badRequest('INVALID_AMOUNT', 'Amount must be positive');

    const posted = await inTransaction(this.prisma.client, async (tx) => {
      const wallets = await this.ledger.lockWallets(tx, [reseller, customer.id]);
      const idempotencyKey = `transfer:${reseller}:${input.idempotencyKey}`;
      const repeated = await this.ledger.findPosted(tx, {
        idempotencyKey,
        type: 'TRANSFER',
        matches: (row) => row.counterpartyWorkspaceId === customer.id && totalOf(row) === amount,
      });
      if (repeated) return repeated;
      assertOpen(wallets);

      const now = this.clock.now();
      await this.credits.expireLots(tx, wallets, reseller, now);
      const paid = (await this.credits.openLots(tx, reseller)).filter((lot) => lot.kind === 'PAID');
      const transferable = lesser(
        sum(paid.map((lot) => lot.remaining)),
        wallets.get(reseller)?.available ?? 0n,
      );
      if (amount > transferable) {
        throw AppError.conflict(
          'INSUFFICIENT_TRANSFERABLE_CREDIT',
          'Not enough paid credit to transfer',
          {
            transferable: formatNanoUsd(transferable),
          },
        );
      }
      const { transaction } = await this.ledger.post(tx, wallets, {
        type: 'TRANSFER',
        workspaceId: reseller,
        counterpartyWorkspaceId: customer.id,
        idempotencyKey,
        legs: [{ from: available(reseller), to: available(customer.id), amount }],
        at: now,
        actorUserId: principal.userId,
        note: input.note ?? null,
      });
      for (const part of await this.credits.takeFrom(tx, paid, amount)) {
        await this.credits.openLot(tx, {
          ...part,
          workspaceId: customer.id,
          sourceTransactionId: transaction.id,
          at: now,
        });
      }
      await this.audit.record(
        {
          principal,
          workspaceId: reseller,
          action: 'credit.transferred',
          targetType: 'ledger_transaction',
          targetId: transaction.id,
          metadata: { customerWorkspaceId: customer.id, amount: input.amount },
        },
        { transaction: tx },
      );
      return transaction;
    });
    const row = await this.prisma.client.ledgerTransaction.findUniqueOrThrow({
      where: { id: posted.id },
      include: { legs: true },
    });
    return toTransferDto(row, reseller, new Map([[customer.id, customer.name]]));
  }

  async overview(principal: SessionPrincipal): Promise<ResellerCreditDto> {
    const reseller = principal.workspaceId;
    const customers = await this.directory.listResellerCustomers(reseller);
    const ids = customers.map((c) => c.id);
    const [balances, paid, allocated, spend] = await Promise.all([
      this.prisma.client.walletBalance.findMany({
        where: { workspaceId: { in: [reseller, ...ids] } },
      }),
      this.prisma.client.creditLot.aggregate({
        where: {
          workspaceId: reseller,
          kind: 'PAID',
          OR: [{ expiresAt: null }, { expiresAt: { gt: this.clock.now() } }],
        },
        _sum: { remaining: true },
      }),
      this.allocatedTotals(reseller),
      this.reports.spendByWorkspace(ids),
    ]);
    const wallets = new Map(balances.map((row) => [row.workspaceId, row]));
    const own = wallets.get(reseller);
    return {
      available: formatNanoUsd(own?.available ?? 0n),
      reserved: formatNanoUsd(own?.reserved ?? 0n),
      distributable: formatNanoUsd(lesser(own?.available ?? 0n, paid._sum.remaining ?? 0n)),
      allocatedTotal: formatNanoUsd(sum([...allocated.values()])),
      customers: customers.map((customer) => ({
        workspaceId: customer.id,
        name: customer.name,
        status: customer.status,
        available: formatNanoUsd(wallets.get(customer.id)?.available ?? 0n),
        reserved: formatNanoUsd(wallets.get(customer.id)?.reserved ?? 0n),
        allocatedTotal: formatNanoUsd(allocated.get(customer.id) ?? 0n),
        spend30d: formatNanoUsd(spend.get(customer.id)?.amount ?? 0n),
        requests30d: spend.get(customer.id)?.requests ?? 0,
      })),
    };
  }

  async customerUsage(
    principal: SessionPrincipal,
    customerId: string,
  ): Promise<ResellerCustomerUsageDto> {
    const customer = await this.linkedCustomer(principal.workspaceId, customerId);
    return {
      workspaceId: customer.id,
      name: customer.name,
      ...(await this.reports.aggregate(customer.id)),
    };
  }

  async listTransfers(principal: SessionPrincipal, query: PageQuery) {
    const reseller = principal.workspaceId;
    const rows = await this.prisma.client.ledgerTransaction.findMany({
      where: { AND: [movementsOf(reseller), afterCursor(query.cursor)] },
      include: { legs: true },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    const ids = rows.map((row) => customerOf(row, reseller));
    const workspaces = await this.directory.getWorkspaces([...new Set(ids)]);
    const names = new Map(workspaces.map((w) => [w.id, w.name]));
    return toPage(rows, query.limit, (row) => toTransferDto(row, reseller, names));
  }

  /** Transfers minus reversals per customer. */
  private async allocatedTotals(reseller: string): Promise<Map<string, NanoUsd>> {
    const from = accountId(available(reseller));
    const rows = await this.prisma.client.$queryRaw<{ customer: string; total: string }[]>`
      SELECT CASE WHEN t.workspace_id = ${reseller} THEN t.counterparty_workspace_id
                  ELSE t.workspace_id END AS customer,
             SUM(CASE WHEN g.from_account_id = ${from} THEN g.amount ELSE -g.amount END)::text AS total
      FROM ledger_transactions t JOIN ledger_legs g ON g.transaction_id = t.id
      WHERE (t.type::text = 'TRANSFER' AND t.workspace_id = ${reseller})
         OR (t.type::text = 'REVERSAL' AND t.counterparty_workspace_id = ${reseller})
      GROUP BY 1`;
    return new Map(rows.map((row) => [row.customer, BigInt(row.total)]));
  }

  /** Same answer for "does not exist" and "not yours". */
  private async linkedCustomer(reseller: string, customerId: string): Promise<WorkspaceSummary> {
    const customer = (await this.directory.listResellerCustomers(reseller)).find(
      (c) => c.id === customerId,
    );
    if (!customer) throw AppError.notFound('Customer not found');
    return customer;
  }

  /** The guard has checked the role; the link structure is checked against the directory. */
  private async assertMayTransfer(resellerId: string, customer: WorkspaceSummary): Promise<void> {
    const reseller = await this.directory.getWorkspace(resellerId);
    if (
      !reseller?.isReseller ||
      reseller.resellerWorkspaceId !== null ||
      customer.isReseller ||
      customer.id === resellerId ||
      customer.resellerWorkspaceId !== resellerId
    ) {
      throw new AppError(
        403,
        'TRANSFER_NOT_ALLOWED',
        'Credit moves only from a reseller to its own customer',
      );
    }
    if (reseller.status !== 'ACTIVE' || customer.status !== 'ACTIVE') {
      throw new BillingError('WORKSPACE_SUSPENDED', 'The workspace is suspended');
    }
  }
}

const movementsOf = (reseller: string) => ({
  OR: [
    { type: 'TRANSFER' as const, workspaceId: reseller },
    { type: 'REVERSAL' as const, counterpartyWorkspaceId: reseller },
  ],
});

function customerOf(row: PostedTransaction, reseller: string): string {
  return (row.workspaceId === reseller ? row.counterpartyWorkspaceId : row.workspaceId) ?? '';
}

function toTransferDto(
  row: PostedTransaction,
  reseller: string,
  names: Map<string, string>,
): TransferDto {
  const customer = customerOf(row, reseller);
  return {
    id: row.id,
    type: row.type === 'REVERSAL' ? 'REVERSAL' : 'TRANSFER',
    customerWorkspaceId: customer,
    customerName: names.get(customer) ?? customer,
    amount: formatNanoUsd(totalOf(row)),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

const lesser = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const sum = (values: bigint[]): bigint => values.reduce((total, value) => total + value, 0n);
