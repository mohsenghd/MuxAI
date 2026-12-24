import { Inject, Injectable } from '@nestjs/common';
import { AppError, CLOCK, EVENT_BUS } from '@muxai/contracts';
import type { Clock, EventBus, ProviderHealthHistoryDto, ProviderKind } from '@muxai/contracts';
import type { GatewayProvider } from '@muxai/database';
import { isInteractivePlanAddress, type AdapterRegistry } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ADAPTERS } from '../adapters.provider.ts';
import { CatalogService, holdsPlanKey, isCapacityProvider } from '../catalog.service.ts';
import { effectiveOptions, hasRequiredCredentials } from '../provider-kinds.ts';

const CHECK_TIMEOUT_MS = 10_000;
/** One failed check can be a blip; the second in a row takes the provider out of routing. */
const FAILURES_UNTIL_UNHEALTHY = 2;

const HOUR_MS = 3_600_000;
const HISTORY_MS = 7 * 24 * HOUR_MS;
const HISTORY_POINTS = 96;

export interface CheckResult {
  ok: boolean;
  latencyMs: number;
  detail: string | null;
}

@Injectable()
export class ProviderHealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: CatalogService,
    @Inject(ADAPTERS) private readonly adapters: AdapterRegistry,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  /** `null` when the provider cannot or should not be checked. */
  async check(provider: GatewayProvider): Promise<CheckResult | null> {
    const adapter = this.adapters.get(provider.kind as ProviderKind);
    const options = effectiveOptions(provider.kind, provider.options as Record<string, unknown>);
    const credentials = this.catalog.credentialsOf(provider);
    if (!adapter || options.healthCheck === false) return null;
    // Its credentials belong to supply accounts, which are checked one by one.
    if (isCapacityProvider(provider)) return null;
    if (!hasRequiredCredentials(provider.kind, options, credentials)) return null;
    if (isInteractivePlanAddress(provider.baseUrl) || holdsPlanKey(provider, credentials))
      return null;
    const { ok, latencyMs, detail } = await adapter.healthCheck({
      providerId: provider.id,
      routeId: 'health-check',
      baseUrl: provider.baseUrl,
      upstreamModel: '',
      credentials: credentials ?? {},
      options,
      timeoutMs: CHECK_TIMEOUT_MS,
      requestId: `health-${provider.id}`,
    });
    const result = { ok, latencyMs, detail: ok ? null : (detail ?? 'check failed') };
    await this.record(provider, result);
    return result;
  }

  async checkAll(): Promise<void> {
    const providers = await this.prisma.client.gatewayProvider.findMany({
      where: { enabled: true },
    });
    await Promise.all(providers.map((provider) => this.check(provider)));
    await this.prisma.client.providerHealthCheck.deleteMany({
      where: { checkedAt: { lt: new Date(this.clock.now().getTime() - HISTORY_MS) } },
    });
  }

  async history(providerId: string, hours: number): Promise<ProviderHealthHistoryDto> {
    const { client } = this.prisma;
    if ((await client.gatewayProvider.count({ where: { id: providerId } })) === 0)
      throw AppError.notFound('Provider not found');
    const to = this.clock.now();
    const from = new Date(to.getTime() - hours * HOUR_MS);
    const bucketMinutes = Math.max(1, Math.ceil((hours * 60) / HISTORY_POINTS));
    const seconds = bucketMinutes * 60;
    const [rows, recentFailures] = await Promise.all([
      client.$queryRaw<{ start: number; checks: number; failures: number; latency: number }[]>`
        SELECT (floor(extract(epoch FROM checked_at) / ${seconds}::int) * ${seconds}::int)::float8 AS start,
               count(*)::int AS checks,
               (count(*) FILTER (WHERE NOT ok))::int AS failures,
               round(avg(latency_ms))::int AS latency
          FROM provider_health_checks
         WHERE provider_id = ${providerId} AND checked_at >= ${from} AND checked_at <= ${to}
         GROUP BY 1 ORDER BY 1`,
      client.providerHealthCheck.findMany({
        where: { providerId, ok: false, checkedAt: { gte: from, lte: to } },
        orderBy: { checkedAt: 'desc' },
        take: 20,
      }),
    ]);
    const checks = rows.reduce((sum, row) => sum + row.checks, 0);
    const failures = rows.reduce((sum, row) => sum + row.failures, 0);
    return {
      providerId,
      from: from.toISOString(),
      to: to.toISOString(),
      checks,
      failures,
      availability: checks === 0 ? null : Math.floor(((checks - failures) * 1_000) / checks) / 10,
      bucketMinutes,
      buckets: rows.map((row) => ({
        start: new Date(row.start * 1_000).toISOString(),
        checks: row.checks,
        failures: row.failures,
        averageLatencyMs: row.latency,
      })),
      recentFailures: recentFailures.map((row) => ({
        checkedAt: row.checkedAt.toISOString(),
        detail: row.detail,
      })),
    };
  }

  private async record(provider: GatewayProvider, result: CheckResult): Promise<void> {
    const detail = result.detail?.slice(0, 500) ?? null;
    const checkedAt = this.clock.now();
    await this.prisma.client.providerHealthCheck.create({
      data: {
        providerId: provider.id,
        checkedAt,
        ok: result.ok,
        latencyMs: Math.round(result.latencyMs),
        detail,
      },
    });
    const before = provider.healthStatus;
    const failures = result.ok ? 0 : provider.healthFailures + 1;
    const status = result.ok
      ? 'HEALTHY'
      : failures >= FAILURES_UNTIL_UNHEALTHY
        ? 'UNHEALTHY'
        : before;
    // Conditional on what was read, so two parallel checks publish one change; and on the address,
    // so a check of the previous configuration does not mark the new one.
    const { count } = await this.prisma.client.gatewayProvider.updateMany({
      where: {
        id: provider.id,
        baseUrl: provider.baseUrl,
        healthStatus: before,
        healthFailures: provider.healthFailures,
      },
      data: {
        healthStatus: status,
        healthFailures: failures,
        healthCheckedAt: checkedAt,
        healthLatencyMs: result.latencyMs,
        healthDetail: detail,
      },
    });
    if (count > 0 && status !== before && (status === 'UNHEALTHY' || before === 'UNHEALTHY')) {
      this.events.publish({
        type: 'provider.health_changed',
        providerId: provider.id,
        providerName: provider.name,
        occurredAt: checkedAt.toISOString(),
        healthy: status === 'HEALTHY',
      });
    }
  }
}
