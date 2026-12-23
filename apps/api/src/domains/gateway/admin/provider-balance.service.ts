import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, EVENT_BUS, formatNanoUsd } from '@muxai/contracts';
import type { Clock, EventBus, ProviderBalanceDto } from '@muxai/contracts';
import type { GatewayProvider } from '@muxai/database';
import { PrismaService } from '../../../common/prisma.service.ts';

export interface SupplierBalance {
  confirmed: bigint | null;
  confirmedAt: Date | null;
  estimated: bigint | null;
  unmeteredAttempts: number;
  low: boolean;
}

/**
 * Credit held at a supplier. A confirmed balance is what an operator read there; the estimate adds
 * later purchases and subtracts metered usage since. The two are never merged.
 */
@Injectable()
export class ProviderBalanceService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  async of(provider: GatewayProvider): Promise<SupplierBalance> {
    const { client } = this.prisma;
    const confirmed = await client.providerCreditEntry.findFirst({
      where: { providerId: provider.id, type: 'CONFIRMED_BALANCE' },
      orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }],
    });
    const purchases = await client.providerCreditEntry.aggregate({
      where: {
        providerId: provider.id,
        type: 'PURCHASE',
        ...(confirmed ? { occurredAt: { gt: confirmed.occurredAt } } : {}),
      },
      _sum: { amount: true },
      _min: { occurredAt: true },
    });
    const since = confirmed?.occurredAt ?? purchases._min.occurredAt;
    if (!since) {
      return {
        confirmed: null,
        confirmedAt: null,
        estimated: null,
        unmeteredAttempts: 0,
        low: false,
      };
    }
    const used = { providerId: provider.id, startedAt: { gte: since } };
    const [metered, unmeteredAttempts] = await Promise.all([
      client.gatewayAttempt.aggregate({ where: used, _sum: { supplierCost: true } }),
      client.gatewayAttempt.count({
        where: { ...used, reachedProvider: true, supplierCost: null },
      }),
    ]);
    const estimated =
      (confirmed?.amount ?? 0n) + (purchases._sum.amount ?? 0n) - (metered._sum.supplierCost ?? 0n);
    return {
      confirmed: confirmed?.amount ?? null,
      confirmedAt: confirmed?.occurredAt ?? null,
      estimated,
      unmeteredAttempts,
      low: provider.lowBalanceThreshold !== null && estimated < provider.lowBalanceThreshold,
    };
  }

  async toDto(provider: GatewayProvider): Promise<ProviderBalanceDto> {
    const balance = await this.of(provider);
    const money = (value: bigint | null): string | null =>
      value === null ? null : formatNanoUsd(value);
    return {
      confirmed: money(balance.confirmed),
      confirmedAt: balance.confirmedAt?.toISOString() ?? null,
      estimated: money(balance.estimated),
      unmeteredAttempts: balance.unmeteredAttempts,
      lowBalanceThreshold: money(provider.lowBalanceThreshold),
      low: balance.low,
    };
  }

  /**
   * Announces a low balance on every run while it lasts, always with the start of the episode. The
   * repeats make up for a crash or a failed subscriber; subscribers recognise them by `occurredAt`.
   */
  async watch(provider: GatewayProvider): Promise<void> {
    const { low } = await this.of(provider);
    const { gatewayProvider } = this.prisma.client;
    if (!low) {
      if (provider.lowBalanceSince) {
        await gatewayProvider.updateMany({
          where: { id: provider.id },
          data: { lowBalanceSince: null },
        });
      }
      return;
    }
    await gatewayProvider.updateMany({
      where: { id: provider.id, lowBalanceSince: null },
      data: { lowBalanceSince: this.clock.now() },
    });
    // Read back: another process may have started the episode, or ended it meanwhile.
    const current = await gatewayProvider.findUnique({ where: { id: provider.id } });
    if (!current?.lowBalanceSince) return;
    this.events.publish({
      type: 'provider.low_balance',
      providerId: current.id,
      providerName: current.name,
      occurredAt: current.lowBalanceSince.toISOString(),
    });
  }
}
