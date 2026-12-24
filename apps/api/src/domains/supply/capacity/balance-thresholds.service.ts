// Below which balance at the seller operators are told, per currency. It stops nothing. They are
// told once when the balance falls below it, and again only after it has been above it.
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { balanceMovement } from '@muxai/billing';
import { AUDIT_PORT, CLOCK, EVENT_BUS } from '@muxai/contracts';
import type {
  AuditPort,
  BalanceThresholdDto,
  Clock,
  EventBus,
  Principal,
  SetBalanceThresholds,
  SupplierBalanceReport,
} from '@muxai/contracts';
import { asSession } from '../../../common/auth/decorators.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { SUPPLY_BALANCE_PORT, type SupplyBalancePort } from '../economics/balance-port.ts';
import { AccountScopesService } from './account-scopes.service.ts';
import { balanceThresholdDto } from './capacity.dto.ts';
import { inTransaction, type Tx } from './database.ts';

@Injectable()
export class BalanceThresholdsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scopes: AccountScopesService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
    /** Balances belong to economics, which depends on this module: looked up on use. */
    private readonly modules: ModuleRef,
  ) {}

  async list(accountId: string): Promise<BalanceThresholdDto[]> {
    const rows = await this.prisma.client.supplyBalanceThreshold.findMany({
      where: { accountId },
      orderBy: { currency: 'asc' },
    });
    return rows.map(balanceThresholdDto);
  }

  /** The whole set. A figure that stays the same keeps what operators were already told. */
  async set(
    principal: Principal,
    accountId: string,
    { thresholds }: SetBalanceThresholds,
  ): Promise<BalanceThresholdDto[]> {
    await this.scopes.required(accountId);
    const { userId } = asSession(principal);
    const crossed = await inTransaction(this.prisma.client, async (tx) => {
      await lockThresholds(tx, accountId);
      const before = await tx.supplyBalanceThreshold.findMany({ where: { accountId } });
      const now = this.clock.now();
      const changed = thresholds.filter(
        ({ currency, threshold }) =>
          !before.some((row) => row.currency === currency && row.threshold === threshold),
      );
      await tx.supplyBalanceThreshold.deleteMany({
        where: { accountId, currency: { notIn: thresholds.map(({ currency }) => currency) } },
      });
      for (const { currency, threshold } of changed) {
        const fields = { threshold, alertedAt: null, updatedByUserId: userId, updatedAt: now };
        await tx.supplyBalanceThreshold.upsert({
          where: { accountId_currency: { accountId, currency } },
          create: { accountId, currency, ...fields },
          update: fields,
        });
      }
      await this.audit.record(
        {
          principal,
          workspaceId: null,
          action: 'supply.balance_thresholds_set',
          targetType: 'supply_account',
          targetId: accountId,
          metadata: {
            thresholds,
            previous: before.map(({ currency, threshold }) => ({ currency, threshold })),
          },
        },
        { transaction: tx },
      );
      // A figure above what the seller reported last is true at once.
      return this.cross(tx, accountId);
    });
    this.announce(accountId, crossed);
    return this.list(accountId);
  }

  /** Stores what the seller reported, or `null` to judge by the last report alone. */
  async heed(accountId: string, report: SupplierBalanceReport | null): Promise<void> {
    const crossed = await inTransaction(this.prisma.client, async (tx) => {
      await lockThresholds(tx, accountId);
      if (report) await this.balances()?.record(accountId, report, { transaction: tx });
      return this.cross(tx, accountId);
    });
    this.announce(accountId, crossed);
  }

  private balances(): SupplyBalancePort | null {
    try {
      return this.modules.get<SupplyBalancePort>(SUPPLY_BALANCE_PORT, { strict: false });
    } catch {
      return null; // no economics in this process
    }
  }

  /** Marks what fell below its figure and clears what is above it again. Returns the former. */
  private async cross(tx: Tx, accountId: string): Promise<string[]> {
    const thresholds = await tx.supplyBalanceThreshold.findMany({ where: { accountId } });
    if (thresholds.length === 0) return [];
    const latest = await this.balances()?.latest([accountId], { transaction: tx });
    const crossed: string[] = [];
    for (const { currency, threshold, alertedAt } of thresholds) {
      const line = latest?.get(accountId)?.balances.find((l) => l.currency === currency);
      if (!line) continue; // not reported: unknown, not zero
      const below = balanceMovement([threshold, line.total])?.decrease !== '0';
      if (below === (alertedAt !== null)) continue;
      await tx.supplyBalanceThreshold.update({
        where: { accountId_currency: { accountId, currency } },
        data: { alertedAt: below ? this.clock.now() : null },
      });
      if (below) crossed.push(currency);
    }
    return crossed;
  }

  private announce(accountId: string, currencies: string[]): void {
    const occurredAt = this.clock.now().toISOString();
    for (const currency of currencies) {
      this.events.publish({ type: 'supply.balance_low', accountId, currency, occurredAt });
    }
  }
}

async function lockThresholds(tx: Tx, accountId: string): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`supply.thresholds:${accountId}`}, 0))`;
}
