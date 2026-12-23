// Operator-only runtime view for the System Health screen. No secrets, no environment values.
import { Controller, Get, Inject, type OnModuleDestroy } from '@nestjs/common';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Redis } from 'ioredis';
import {
  JOB_REGISTRY,
  type ApiData,
  type DependencyProbe,
  type JobRegistry,
  type SystemHealth,
  type SystemMetrics,
} from '@muxai/contracts';
import { RequireOperator } from '../../common/auth/decorators.ts';
import { PgBossJobRegistry } from '../../common/jobs/index.ts';
import { PrismaService } from '../../common/prisma.service.ts';
import { REDIS } from '../../common/tokens.ts';
import { MetricsCollector } from './metrics.collector.ts';
import { SupplyMetricsService } from './supply-metrics.service.ts';

const LAG_RESOLUTION_MS = 20;
const PROBE_TIMEOUT_MS = 2000;

function withTimeout<T>(work: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), PROBE_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => clearTimeout(timer));
}

async function probe(work: () => PromiseLike<unknown>): Promise<DependencyProbe> {
  const started = performance.now();
  try {
    await withTimeout(work());
    return { ok: true, latencyMs: Math.round((performance.now() - started) * 100) / 100 };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

@RequireOperator()
@Controller('api/admin/system')
export class SystemHealthController implements OnModuleDestroy {
  private readonly lag = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(JOB_REGISTRY) private readonly jobs: JobRegistry,
    private readonly metrics: MetricsCollector,
    private readonly supply: SupplyMetricsService,
  ) {
    this.lag.enable();
  }

  onModuleDestroy(): void {
    this.lag.disable();
  }

  /** For monitoring: the counters and supply totals without the probes of the health view. */
  @Get('metrics')
  async systemMetrics(): Promise<ApiData<SystemMetrics>> {
    const [queues, supply] = await Promise.all([this.queues(), this.supplyMetrics()]);
    return {
      data: {
        generatedAt: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        routes: this.metrics.routeCounters(),
        operations: this.metrics.operationCounters(),
        jobs: { queues },
        supply,
      },
    };
  }

  /** Only the pg-boss driver can report depth. */
  private queues() {
    return this.jobs instanceof PgBossJobRegistry
      ? withTimeout(this.jobs.queueDepth()).catch(() => null)
      : Promise.resolve(null);
  }

  private supplyMetrics() {
    return withTimeout(this.supply.read()).catch(() => null);
  }

  @Get('health')
  async health(): Promise<ApiData<SystemHealth>> {
    const [database, redis, queues, supply] = await Promise.all([
      probe(() => this.prisma.client.$queryRaw`SELECT 1`),
      probe(() => this.redis.ping()),
      this.queues(),
      this.supplyMetrics(),
    ]);
    const memory = process.memoryUsage();
    // The histogram records the whole sampling interval; lag is the excess over it.
    const lagMs = (ns: number) =>
      Number.isFinite(ns) ? Math.max(0, Math.round((ns / 1e6 - LAG_RESOLUTION_MS) * 100) / 100) : 0;
    return {
      data: {
        status: !database.ok ? 'down' : !redis.ok || queues === null ? 'degraded' : 'ok',
        generatedAt: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        memory: {
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
        },
        eventLoopLag: {
          meanMs: lagMs(this.lag.mean),
          p99Ms: lagMs(this.lag.percentile(99)),
          maxMs: lagMs(this.lag.max),
        },
        database,
        redis,
        jobs: { queues },
        routes: this.metrics.routeCounters(),
        operations: this.metrics.operationCounters(),
        supply,
      },
    };
  }
}
