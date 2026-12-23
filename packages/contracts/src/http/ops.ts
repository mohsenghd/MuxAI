// HTTP DTOs of the ops domain (health, metrics). File owner: ATLAS.
import { z } from 'zod';

export const healthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z
    .record(z.string(), z.object({ ok: z.boolean(), detail: z.string().optional() }))
    .optional(),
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

/**
 * Totals of the whole platform, without any account, customer or request ID. `null` = could not be
 * read, never zero.
 */
export const supplyMetricsSchema = z.object({
  /** When the reconciliations last ran; they are repeated at most once a minute. */
  reconciledAt: z.string(),
  capacity: z
    .object({
      /** Accounts that are not archived; only the first 500 are measured. */
      accounts: count,
      /** Accounts that would admit a typical request now, on capacity grounds alone. */
      admitting: count,
      /** Used share of the fullest quota window of any account, in basis points. */
      highestUtilizationBps: count.nullable(),
    })
    .nullable(),
  /** Requests holding supplier capacity now. */
  inFlight: count.nullable(),
  holds: z
    .object({
      /** Capacity reservations that are not closed yet. */
      held: count,
      /** Reservations whose result was lost and that wait for a figure. */
      reconcile: count,
      /** Enforcement holds an operator has not lifted. */
      enforcement: count,
    })
    .nullable(),
  /** How long the oldest expired reservation has waited for the sweeper; 0 = none is waiting. */
  sweeperLagSeconds: count.nullable(),
  openIncidents: count.nullable(),
  /** Number of differences of each reconciliation; `null` = it could not run. */
  reconciliation: z.object({
    ledger: count.nullable(),
    procurement: count.nullable(),
    capacity: count.nullable(),
    /** Supplier keys or references shared by live accounts. */
    inventory: count.nullable(),
  }),
});
export type SupplyMetrics = z.infer<typeof supplyMetricsSchema>;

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
  /** `null` = the supply domain could not be read. */
  supply: supplyMetricsSchema.nullable().optional(),
});
export type SystemHealth = z.infer<typeof systemHealthSchema>;

/** GET /api/admin/system/metrics (operator only). The figures of the health view, for monitoring. */
export const systemMetricsSchema = systemHealthSchema
  .pick({ generatedAt: true, uptimeSeconds: true, routes: true, operations: true, jobs: true })
  .extend({ supply: supplyMetricsSchema.nullable() });
export type SystemMetrics = z.infer<typeof systemMetricsSchema>;
