import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, formatNanoUsd } from '@muxai/contracts';
import type {
  Clock,
  GatewayHealthDto,
  ProviderKind,
  RouteHealthDto,
  RouteUsageDto,
} from '@muxai/contracts';
import { EMPTY_SNAPSHOT } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { GatewayRedis } from '../state/gateway-redis.ts';
import { RouteStateService } from '../state/route-state.service.ts';
import { ProvidersService } from './providers.service.ts';

const HOUR_MS = 3_600_000;
const RECENT_FAILURES = 20;

interface RouteStats {
  route_id: string;
  attempts: number;
  failures: number;
  p50: number | null;
  p95: number | null;
  last_success: Date | null;
  last_failure: Date | null;
}
interface UsageRow {
  route_id: string;
  attempts: number;
  successes: number;
  input: bigint;
  cached: bigint;
  cache_write: bigint;
  output: bigint;
  images: bigint;
  audio: number;
  video: number;
  supplier_cost: string;
  unmetered: number;
}

@Injectable()
export class MonitoringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: ProvidersService,
    private readonly redis: GatewayRedis,
    private readonly state: RouteStateService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async health(): Promise<GatewayHealthDto> {
    const { client } = this.prisma;
    const now = this.clock.now();
    const hourAgo = new Date(now.getTime() - HOUR_MS);
    const dayAgo = new Date(now.getTime() - 24 * HOUR_MS);
    const [providers, stats, unconfirmedSettlements, failures] = await Promise.all([
      client.gatewayProvider.findMany({
        orderBy: { name: 'asc' },
        include: { routes: { orderBy: [{ modelId: 'asc' }, { priority: 'asc' }] } },
      }),
      // Attempts the client aborted say nothing about the route.
      client.$queryRaw<RouteStats[]>`
        SELECT route_id,
               (count(*) FILTER (WHERE started_at >= ${hourAgo}))::int AS attempts,
               (count(*) FILTER (WHERE started_at >= ${hourAgo} AND result <> 'success'))::int AS failures,
               (percentile_cont(0.5) WITHIN GROUP (ORDER BY first_byte_ms)
                 FILTER (WHERE started_at >= ${hourAgo} AND first_byte_ms IS NOT NULL))::float8 AS p50,
               (percentile_cont(0.95) WITHIN GROUP (ORDER BY first_byte_ms)
                 FILTER (WHERE started_at >= ${hourAgo} AND first_byte_ms IS NOT NULL))::float8 AS p95,
               max(started_at) FILTER (WHERE result = 'success') AS last_success,
               max(started_at) FILTER (WHERE result <> 'success') AS last_failure
          FROM gateway_attempts
         WHERE started_at >= ${dayAgo} AND result <> 'aborted'
         GROUP BY route_id`,
      client.gatewayRequest.count({
        where: { settlement: 'HELD', createdAt: { lt: new Date(now.getTime() - 60_000) } },
      }),
      client.gatewayRequest.findMany({
        where: {
          status: { in: ['FAILED', 'PARTIAL'] },
          OR: [{ errorCode: null }, { errorCode: { not: 'client_closed_request' } }],
        },
        orderBy: { createdAt: 'desc' },
        take: RECENT_FAILURES,
        include: { attempts: { orderBy: { sequence: 'asc' } } },
      }),
    ]);
    const snapshots = await this.state.snapshot(
      providers.flatMap((p) => p.routes.map((route) => route.id)),
    );
    const byRoute = new Map(stats.map((row) => [row.route_id, row]));
    const round = (value: number | null | undefined): number | null =>
      value === null || value === undefined ? null : Math.round(value);

    return {
      generatedAt: now.toISOString(),
      sharedState: this.redis.available ? 'redis' : 'local',
      providers: providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        kind: provider.kind as ProviderKind,
        status: this.providers.status(provider),
        checkedAt: provider.healthCheckedAt?.toISOString() ?? null,
        latencyMs: provider.healthLatencyMs,
        detail: provider.healthDetail,
        routes: provider.routes.map((route): RouteHealthDto => {
          const row = byRoute.get(route.id);
          const live = snapshots.get(route.id) ?? EMPTY_SNAPSHOT;
          const attempts = row?.attempts ?? 0;
          const failed = row?.failures ?? 0;
          return {
            routeId: route.id,
            modelId: route.modelId,
            upstreamModel: route.upstreamModel,
            enabled: route.enabled,
            breaker: live.breaker,
            pausedUntil:
              live.pausedUntil === null ? null : new Date(live.pausedUntil).toISOString(),
            inFlight: live.inFlight,
            maxConcurrency: route.maxConcurrency,
            attempts,
            failures: failed,
            errorRate: attempts === 0 ? null : Math.round((failed * 1_000) / attempts) / 10,
            firstContentP50Ms: round(row?.p50),
            firstContentP95Ms: round(row?.p95),
            lastSuccessAt: row?.last_success?.toISOString() ?? null,
            lastFailureAt: row?.last_failure?.toISOString() ?? null,
          };
        }),
      })),
      unconfirmedSettlements,
      recentFailures: failures.map((request) => ({
        requestId: request.id,
        workspaceId: request.workspaceId,
        modelId: request.modelId,
        status: request.status === 'PARTIAL' ? 'PARTIAL' : 'FAILED',
        errorCode: request.errorCode,
        createdAt: request.createdAt.toISOString(),
        attempts: request.attempts.map((attempt) => ({
          routeId: attempt.routeId,
          result: attempt.result,
          detail: attempt.errorDetail ?? attempt.errorCode,
          totalMs: attempt.totalMs,
        })),
      })),
    };
  }

  /** Volumes and supplier-price cost per route. Revenue and profit are billing's reports. */
  async routeUsage(days: number): Promise<RouteUsageDto[]> {
    const since = new Date(this.clock.now().getTime() - days * 24 * HOUR_MS);
    const [rows, routes] = await Promise.all([
      this.prisma.client.$queryRaw<UsageRow[]>`
        SELECT route_id,
               count(*)::int AS attempts,
               (count(*) FILTER (WHERE result = 'success'))::int AS successes,
               COALESCE(sum((usage->>'inputTokens')::bigint), 0)::bigint AS input,
               COALESCE(sum((usage->>'cachedInputTokens')::bigint), 0)::bigint AS cached,
               COALESCE(sum((usage->>'cacheWriteTokens')::bigint), 0)::bigint AS cache_write,
               COALESCE(sum((usage->>'outputTokens')::bigint), 0)::bigint AS output,
               COALESCE(sum((usage->>'images')::bigint), 0)::bigint AS images,
               COALESCE(sum((usage->>'audioSeconds')::float8), 0)::float8 AS audio,
               COALESCE(sum((usage->>'videoSeconds')::float8), 0)::float8 AS video,
               COALESCE(sum(supplier_cost), 0)::text AS supplier_cost,
               (count(*) FILTER (WHERE reached_provider AND supplier_cost IS NULL))::int AS unmetered
          FROM gateway_attempts
         WHERE started_at >= ${since}
         GROUP BY route_id`,
      this.prisma.client.providerRoute.findMany({
        include: { provider: { select: { name: true } } },
      }),
    ]);
    const byRoute = new Map(rows.map((row) => [row.route_id, row]));
    return routes.map((route) => {
      const row = byRoute.get(route.id);
      return {
        routeId: route.id,
        modelId: route.modelId,
        providerId: route.providerId,
        providerName: route.provider.name,
        attempts: row?.attempts ?? 0,
        successes: row?.successes ?? 0,
        inputTokens: Number(row?.input ?? 0),
        cachedInputTokens: Number(row?.cached ?? 0),
        cacheWriteTokens: Number(row?.cache_write ?? 0),
        outputTokens: Number(row?.output ?? 0),
        images: Number(row?.images ?? 0),
        audioSeconds: row?.audio ?? 0,
        videoSeconds: row?.video ?? 0,
        supplierCost: formatNanoUsd(BigInt(row?.supplier_cost ?? '0')),
        unmeteredAttempts: row?.unmetered ?? 0,
      };
    });
  }
}
