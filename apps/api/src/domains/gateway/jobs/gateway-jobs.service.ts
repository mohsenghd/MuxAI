import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  BILLING_PORT,
  CLOCK,
  emptyUsage,
  JOB_REGISTRY,
  normalizedUsageSchema,
} from '@muxai/contracts';
import type {
  BillingPort,
  Clock,
  JobRegistry,
  NormalizedUsage,
  RouteAttempt,
  UnitPrices,
} from '@muxai/contracts';
import type { GatewayAttempt, GatewayRequest } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { readOverage } from '../overage.ts';
import { PROCESS_ROLE, type ProcessRole } from '../../../common/tokens.ts';
import { ProviderBalanceService } from '../admin/provider-balance.service.ts';
import { ProviderHealthService } from '../admin/provider-health.service.ts';
import { BATCH_JOB, BatchService } from '../batch/batch.service.ts';
import { parseUnitPrices, toUnitCosts } from '../catalog.service.ts';
import { RequestLogService } from '../request-log.service.ts';

const EVERY_SECONDS = 60;
/** The request itself retries for about half a second; leave it alone that long and more. */
const SETTLEMENT_GRACE_MS = 60_000;
const SETTLEMENT_BATCH = 50;

@Injectable()
export class GatewayJobsService implements OnModuleInit {
  private readonly logger = new Logger('GatewayJobs');

  constructor(
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    @Inject(BILLING_PORT) private readonly billing: BillingPort,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly prisma: PrismaService,
    private readonly health: ProviderHealthService,
    private readonly balances: ProviderBalanceService,
    private readonly requests: RequestLogService,
    private readonly batches: BatchService,
  ) {}

  onModuleInit(): void {
    if (this.role !== 'worker') return;
    this.jobs.register('gateway.provider-health', () => this.watchProviders());
    this.jobs.schedule('gateway.provider-health', EVERY_SECONDS);
    this.jobs.register('gateway.confirm-settlements', () => this.confirmSettlements());
    this.jobs.schedule('gateway.confirm-settlements', EVERY_SECONDS);
    this.jobs.register(BATCH_JOB, () => this.batches.runWaiting());
    this.jobs.schedule(BATCH_JOB, EVERY_SECONDS);
  }

  async watchProviders(): Promise<void> {
    await this.health.checkAll();
    const providers = await this.prisma.client.gatewayProvider.findMany({
      where: { OR: [{ lowBalanceThreshold: { not: null } }, { lowBalanceSince: { not: null } }] },
    });
    for (const provider of providers) await this.balances.watch(provider);
  }

  /**
   * Repeats settlements that were not confirmed. Billing is idempotent per reservation, so a
   * repeat of one that did arrive changes nothing. Requests that never finished (a crash) have no
   * recorded result; their holds expire in billing.
   */
  async confirmSettlements(): Promise<void> {
    const rows = await this.prisma.client.gatewayRequest.findMany({
      where: {
        settlement: 'HELD',
        status: { in: ['COMPLETED', 'PARTIAL', 'FAILED'] },
        reservationId: { not: null },
        completedAt: { lt: new Date(this.clock.now().getTime() - SETTLEMENT_GRACE_MS) },
      },
      orderBy: { completedAt: 'asc' },
      take: SETTLEMENT_BATCH,
      include: { attempts: { orderBy: { sequence: 'asc' } } },
    });
    for (const row of rows) {
      try {
        await this.confirm(row);
      } catch (error) {
        this.logger.error(
          `request=${row.id} settlement still not confirmed: ${describeError(error)}`,
        );
      }
    }
  }

  private async confirm(row: GatewayRequest & { attempts: GatewayAttempt[] }): Promise<void> {
    const { reservationId } = row;
    if (reservationId === null) return;
    if (!row.attempts.some((attempt) => attempt.reachedProvider)) {
      await this.billing.release(reservationId, 'no provider was reached');
      await this.requests.settlementConfirmed(row.id, null);
      return;
    }
    const versions = await this.prisma.client.routeCostVersion.findMany({
      where: { id: { in: row.attempts.flatMap(({ costVersionId }) => costVersionId ?? []) } },
    });
    const costs = new Map(versions.map((version) => [version.id, toUnitCosts(version)]));
    const settlement = await this.billing.settle({
      reservationId,
      outcome:
        row.status === 'COMPLETED' ? 'completed' : row.status === 'PARTIAL' ? 'partial' : 'failed',
      usage: storedUsage(row),
      attempts: row.attempts.map((attempt): RouteAttempt => ({
        routeId: attempt.routeId,
        providerId: attempt.providerId,
        upstreamModel: attempt.upstreamModel,
        startedAt: attempt.startedAt.toISOString(),
        firstByteMs: attempt.firstByteMs,
        totalMs: attempt.totalMs,
        result: attempt.result,
        reachedProvider: attempt.reachedProvider,
        usage: attempt.usage === null ? null : normalizedUsageSchema.parse(attempt.usage),
        costVersionId: attempt.costVersionId,
        ...(attempt.costBasis === 'FIXED_CAPACITY'
          ? {
              costBasis: 'FIXED_CAPACITY',
              landedUnitCosts: storedCosts(attempt.incrementalUnitCosts),
              planningUnitCosts: storedCosts(attempt.planningUnitCosts),
              costRateId: attempt.costRateId,
              supplyAccountId: attempt.supplyAccountId,
              capacityReservationId: attempt.capacityReservationId,
              ...(attempt.overage === null ? {} : { overage: readOverage(attempt.overage) }),
            }
          : { landedUnitCosts: costs.get(attempt.costVersionId ?? '') ?? null }),
      })),
    });
    await this.requests.settlementConfirmed(row.id, settlement);
  }
}

const storedCosts = (stored: unknown): UnitPrices | null =>
  stored === null ? null : parseUnitPrices(stored);

function storedUsage(row: GatewayRequest): NormalizedUsage {
  const source = normalizedUsageSchema.shape.source.catch('unknown').parse(row.usageSource);
  if (row.status === 'FAILED') return emptyUsage('unknown');
  return {
    ...emptyUsage(source),
    inputTokens: row.inputTokens,
    cachedInputTokens: row.cachedInputTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    images: row.images,
    audioSeconds: row.audioSeconds,
    videoSeconds: row.videoSeconds,
    requests: 1,
  };
}
