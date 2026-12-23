import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, formatNanoUsd } from '@muxai/contracts';
import type {
  Clock,
  GatewayHealthDto,
  ProviderKind,
  RouteHealthDto,
  RouteUsageDto,
  SupplySourceRef,
  SupplyType,
} from '@muxai/contracts';
import { EMPTY_SNAPSHOT, routeStateKey, type RouteSnapshot } from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { GatewayRedis } from '../state/gateway-redis.ts';
import { RouteStateService } from '../state/route-state.service.ts';
import { isCapacityProvider, isDemoProvider } from '../catalog.service.ts';
import { SupplyPorts } from '../supply/supply-ports.service.ts';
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

const accountKey = (routeId: string, accountId: string): string =>
  routeStateKey({ routeId, source: { accountId } as SupplySourceRef });

/** A route over several accounts is closed to requests only when all of them are. */
function combined(states: readonly RouteSnapshot[]): RouteSnapshot {
  if (states.length < 2) return states[0] ?? EMPTY_SNAPSHOT;
  const pauses = states.flatMap(({ pausedUntil }) => pausedUntil ?? []);
  const all = (breaker: RouteSnapshot['breaker']): boolean =>
    states.every((state) => state.breaker === breaker);
  return {
    ...EMPTY_SNAPSHOT,
    breaker: all('open') ? 'open' : all('closed') ? 'closed' : 'half_open',
    pausedUntil: pauses.length === states.length ? Math.min(...pauses) : null,
    inFlight: states.reduce((sum, { inFlight }) => sum + inFlight, 0),
  };
}

@Injectable()
export class MonitoringService {
  private readonly logger = new Logger('Monitoring');

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: ProvidersService,
    private readonly redis: GatewayRedis,
    private readonly state: RouteStateService,
    private readonly supply: SupplyPorts,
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
          status: { in: ['FAILED', 'PARTIAL', 'INTERRUPTED'] },
          OR: [{ errorCode: null }, { errorCode: { not: 'client_closed_request' } }],
        },
        orderBy: { createdAt: 'desc' },
        take: RECENT_FAILURES,
        include: { attempts: { orderBy: { sequence: 'asc' } } },
      }),
    ]);
    const accountsOf = await this.supplyAccounts();
    const keysOf = (provider: (typeof providers)[number], routeId: string): string[] =>
      isCapacityProvider(provider)
        ? (accountsOf.get(provider.id) ?? []).map((accountId) => accountKey(routeId, accountId))
        : [routeId];
    const snapshots = await this.state.snapshot(
      providers.flatMap((p) => p.routes.flatMap((route) => keysOf(p, route.id))),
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
        demo: isDemoProvider(provider),
        supplyType: provider.supplyType as SupplyType,
        status: this.providers.status(provider),
        checkedAt: provider.healthCheckedAt?.toISOString() ?? null,
        latencyMs: provider.healthLatencyMs,
        detail: provider.healthDetail,
        routes: provider.routes.map((route): RouteHealthDto => {
          const row = byRoute.get(route.id);
          const states = keysOf(provider, route.id).map(
            (key) => snapshots.get(key) ?? EMPTY_SNAPSHOT,
          );
          const live = combined(states);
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
            accounts: isCapacityProvider(provider)
              ? {
                  total: states.length,
                  paused: states.filter(({ pausedUntil }) => pausedUntil !== null).length,
                }
              : null,
          };
        }),
      })),
      unconfirmedSettlements,
      recentFailures: failures.map((request) => ({
        requestId: request.id,
        workspaceId: request.workspaceId,
        modelId: request.modelId,
        status:
          request.status === 'PARTIAL' || request.status === 'INTERRUPTED'
            ? request.status
            : 'FAILED',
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

  /** Accounts in use per provider. The page is still of use when the inventory cannot say. */
  private async supplyAccounts(): Promise<Map<string, string[]>> {
    const accounts = new Map<string, string[]>();
    try {
      for (const account of (await this.supply.directory?.accountSummaries()) ?? []) {
        if (account.archivedAt === null)
          accounts.set(account.providerId, [
            ...(accounts.get(account.providerId) ?? []),
            account.id,
          ]);
      }
    } catch (error) {
      this.logger.error(`supply accounts not readable: ${describeError(error)}`);
    }
    return accounts;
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
