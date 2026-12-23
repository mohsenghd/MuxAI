import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, EVENT_BUS } from '@muxai/contracts';
import type { Clock, EventBus, ProviderKind } from '@muxai/contracts';
import type { GatewayProvider } from '@muxai/database';
import type { AdapterRegistry } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ADAPTERS } from '../adapters.provider.ts';
import { CatalogService } from '../catalog.service.ts';
import { hasRequiredCredentials } from '../provider-kinds.ts';

const CHECK_TIMEOUT_MS = 10_000;
/** One failed check can be a blip; the second in a row takes the provider out of routing. */
const FAILURES_UNTIL_UNHEALTHY = 2;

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
    const options = provider.options as Record<string, unknown>;
    const credentials = this.catalog.credentialsOf(provider);
    if (!adapter || options.healthCheck === false) return null;
    if (!hasRequiredCredentials(provider.kind, options, credentials)) return null;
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
  }

  private async record(provider: GatewayProvider, result: CheckResult): Promise<void> {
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
        healthCheckedAt: this.clock.now(),
        healthLatencyMs: result.latencyMs,
        healthDetail: result.detail?.slice(0, 500) ?? null,
      },
    });
    if (count > 0 && status !== before && (status === 'UNHEALTHY' || before === 'UNHEALTHY')) {
      this.events.publish({
        type: 'provider.health_changed',
        providerId: provider.id,
        healthy: status === 'HEALTHY',
      });
    }
  }
}
