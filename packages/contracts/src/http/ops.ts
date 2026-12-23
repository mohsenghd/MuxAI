// HTTP DTOs of the ops domain (health, metrics). File owner: ATLAS.
import { z } from 'zod';

export const healthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.record(z.string(), z.object({ ok: z.boolean(), detail: z.string().optional() })).optional(),
});
export type Health = z.infer<typeof healthSchema>;

const count = z.number().int().nonnegative();
const millis = z.number().nonnegative();

export const dependencyProbeSchema = z.object({
  ok: z.boolean(),
  /** Round-trip time; null when the probe failed. */
  latencyMs: millis.nullable(),
});
export type DependencyProbe = z.infer<typeof dependencyProbeSchema>;

export const latencyCounterSchema = z.object({
  /** "METHOD /route/:pattern" for HTTP routes, or the name an operation was recorded under. */
  name: z.string(),
  count,
  clientErrors: count,
  serverErrors: count,
  avgMs: millis,
  /** Over the most recent samples only. */
  p95Ms: millis,
  maxMs: millis,
});
export type LatencyCounter = z.infer<typeof latencyCounterSchema>;

export const queueDepthSchema = z.object({
  queue: z.string(),
  waiting: count,
  active: count,
  failed: count,
  /** When a job of this queue last finished, successfully or not; `null` = not yet (or purged). */
  lastRunAt: z.string().nullable().optional(),
  /** How long the oldest job that is due has been waiting for a worker. */
  lagSeconds: count.optional(),
  /** When a job last failed for good (after its retries). */
  lastFailedAt: z.string().nullable().optional(),
});

/** GET /api/admin/system/health (operator only). Counters are for this API process since start. */
export const systemHealthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  generatedAt: z.string(),
  uptimeSeconds: count,
  memory: z.object({ rssBytes: count, heapUsedBytes: count, heapTotalBytes: count }),
  eventLoopLag: z.object({ meanMs: millis, p99Ms: millis, maxMs: millis }),
  database: dependencyProbeSchema,
  redis: dependencyProbeSchema,
  /** `queues` is null when queue depth cannot be read. */
  jobs: z.object({ queues: z.array(queueDepthSchema).nullable() }),
  routes: z.array(latencyCounterSchema),
  operations: z.array(latencyCounterSchema),
});
export type SystemHealth = z.infer<typeof systemHealthSchema>;
