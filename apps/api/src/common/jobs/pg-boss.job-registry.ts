// JobRegistry on pg-boss (PostgreSQL). Owner: ATLAS.
//
// Semantics:
// - Queues use the pg-boss "short" policy: at most one job per (name, dedupeKey) in the
//   `created` state. A job that is running or waiting for a retry does not suppress a new one,
//   so work enqueued while its predecessor runs is never lost. Handlers must be idempotent.
// - Jobs without a dedupeKey get a random key and are never deduplicated.
// - `schedule` is a worker-side timer that sends with `singletonSeconds`, so several workers
//   still produce one run per interval.
// - Payloads must be JSON-serializable (no bigint; pass money as decimal strings).
import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type Provider,
} from '@nestjs/common';
import { PgBoss } from 'pg-boss';
import type { Env } from '@muxai/config';
import {
  JOB_REGISTRY,
  type EnqueueOptions,
  type JobEnvelope,
  type JobHandlerOptions,
  type JobRegistry,
} from '@muxai/contracts';
import { ENV, PROCESS_ROLE, type ProcessRole } from '../tokens.ts';

export const JOB_REGISTRY_OPTIONS = Symbol.for('muxai.JobRegistryOptions');

export interface JobRegistryOptions {
  schema?: string;
  /** Worker polling interval; pg-boss minimum is 0.5. */
  pollingIntervalSeconds?: number;
  /** Base delay of the exponential retry backoff. */
  retryDelaySeconds?: number;
  shutdownTimeoutMs?: number;
}

export interface QueueDepth {
  queue: string;
  waiting: number;
  active: number;
  failed: number;
  lastRunAt: string | null;
  lagSeconds: number;
  lastFailedAt: string | null;
}

const DEFAULT_ATTEMPTS = 3;
const SCHEDULE_KEY = 'schedule';

interface Registration {
  handler: (job: JobEnvelope<unknown>) => Promise<void>;
  concurrency: number;
}

/** pg-boss accepts only `[A-Za-z0-9_.\-/]` in queue names. */
export function queueName(jobName: string): string {
  return jobName.replace(/[^\w.\-/]/g, '.');
}

/** Error class and code only: messages can echo job payloads (e.g. validation errors). */
function describeError(error: unknown): { error: string; code?: string } {
  if (!(error instanceof Error)) return { error: typeof error };
  const code = (error as { code?: unknown }).code;
  return { error: error.name, ...(typeof code === 'string' ? { code } : {}) };
}

@Injectable()
export class PgBossJobRegistry implements JobRegistry, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Jobs');
  private readonly schema: string;
  private readonly pollingIntervalSeconds: number;
  private readonly retryDelaySeconds: number;
  private readonly shutdownTimeoutMs: number;
  private readonly registrations = new Map<string, Registration>();
  private readonly schedules = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly queues = new Map<string, Promise<void>>();
  private starting: Promise<PgBoss> | undefined;
  private bootstrapped = false;
  private stopped = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PROCESS_ROLE) private readonly role: ProcessRole,
    @Optional() @Inject(JOB_REGISTRY_OPTIONS) options?: JobRegistryOptions,
  ) {
    if (env.QUEUE_DRIVER !== 'pg') {
      throw new Error(`QUEUE_DRIVER=${env.QUEUE_DRIVER} is not implemented; only "pg" is available`);
    }
    this.schema = options?.schema ?? 'pgboss';
    this.pollingIntervalSeconds = options?.pollingIntervalSeconds ?? 1;
    this.retryDelaySeconds = options?.retryDelaySeconds ?? 2;
    this.shutdownTimeoutMs = options?.shutdownTimeoutMs ?? 15_000;
  }

  register<T>(name: string, handler: (job: JobEnvelope<T>) => Promise<void>, opts: JobHandlerOptions = {}): void {
    if (this.registrations.has(name)) throw new Error(`Job "${name}" is already registered`);
    this.registrations.set(name, {
      handler: handler as Registration['handler'],
      concurrency: opts.concurrency ?? 1,
    });
    // Registrations made during module init are started together at bootstrap.
    if (this.bootstrapped && this.role === 'worker') {
      void this.startWorker(name).catch((e: unknown) => this.log('worker start failed', name, e));
    }
  }

  async enqueue<T>(name: string, job: JobEnvelope<T>, opts: EnqueueOptions = {}): Promise<void> {
    const boss = await this.boss();
    await this.ensureQueue(boss, name);
    await boss.send(
      queueName(name),
      { workspaceId: job.workspaceId, payload: job.payload },
      {
        singletonKey: opts.dedupeKey ?? randomUUID(),
        ...(opts.delayMs && opts.delayMs > 0 ? { startAfter: new Date(Date.now() + opts.delayMs) } : {}),
        ...this.retryOptions(opts.attempts ?? DEFAULT_ATTEMPTS),
      },
    );
  }

  schedule(name: string, everySeconds: number): void {
    if (!Number.isInteger(everySeconds) || everySeconds < 1) {
      throw new Error('schedule interval must be a positive integer number of seconds');
    }
    this.schedules.set(name, everySeconds);
    if (this.bootstrapped && this.role === 'worker') this.startTimer(name, everySeconds);
  }

  /**
   * Jobs per queue, for the operator health screen. Every queue a worker has created is listed,
   * also one with no job left. A scheduled job whose worker is gone shows as an old `lastRunAt`
   * (nothing enqueues it any more), one that is enqueued but not picked up as `lagSeconds`.
   */
  async queueDepth(): Promise<QueueDepth[]> {
    const boss = await this.boss();
    // The schema name comes from code, never from input.
    const { rows } = await boss.getDb().executeSql(
      `SELECT q.name AS queue,
              count(*) FILTER (WHERE j.state IN ('created','retry'))::int AS waiting,
              count(*) FILTER (WHERE j.state = 'active')::int AS active,
              count(*) FILTER (WHERE j.state = 'failed')::int AS failed,
              max(j.completed_on) FILTER (WHERE j.state IN ('completed','failed')) AS "lastRunAt",
              max(j.completed_on) FILTER (WHERE j.state = 'failed') AS "lastFailedAt",
              COALESCE(floor(EXTRACT(EPOCH FROM now() - min(j.start_after)
                FILTER (WHERE j.state IN ('created','retry') AND j.start_after <= now()))), 0)::int
                AS "lagSeconds"
         FROM "${this.schema}".queue q
         LEFT JOIN "${this.schema}".job j ON j.name = q.name
        WHERE q.name NOT LIKE '\\_\\_%'
        GROUP BY q.name ORDER BY q.name`,
      [],
    );
    const iso = (value: unknown): string | null =>
      value === null ? null : new Date(value as string | Date).toISOString();
    return (rows as QueueDepth[]).map((row) => ({
      ...row,
      lastRunAt: iso(row.lastRunAt),
      lastFailedAt: iso(row.lastFailedAt),
    }));
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.boss();
    this.bootstrapped = true;
    if (this.role !== 'worker') return;
    for (const name of this.registrations.keys()) await this.startWorker(name);
    for (const [name, every] of this.schedules) this.startTimer(name, every);
    this.logger.log(JSON.stringify({ msg: 'jobs ready', handlers: this.registrations.size, schedules: this.schedules.size }));
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const starting = this.starting;
    this.starting = undefined;
    if (!starting) return;
    const boss = await starting.catch(() => undefined);
    await boss?.stop({ graceful: true, close: true, timeout: this.shutdownTimeoutMs });
  }

  private boss(): Promise<PgBoss> {
    if (this.stopped) return Promise.reject(new Error('JobRegistry is shut down'));
    this.starting ??= this.startBoss().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  private async startBoss(): Promise<PgBoss> {
    const worker = this.role === 'worker';
    const boss = new PgBoss({
      connectionString: this.env.DATABASE_URL,
      schema: this.schema,
      application_name: `muxai-jobs-${this.role}`,
      max: worker ? 6 : 2,
      supervise: worker,
      schedule: false, // intervals are driven by `startTimer`
    });
    boss.on('error', (error) => this.logger.error(JSON.stringify({ msg: 'queue error', ...describeError(error) })));
    await boss.start();
    return boss;
  }

  private ensureQueue(boss: PgBoss, name: string): Promise<void> {
    const queue = queueName(name);
    let created = this.queues.get(queue);
    if (!created) {
      created = boss.createQueue(queue, { policy: 'short' }).catch((error: unknown) => {
        this.queues.delete(queue);
        throw error;
      });
      this.queues.set(queue, created);
    }
    return created;
  }

  private retryOptions(attempts: number) {
    return {
      retryLimit: Math.max(0, attempts - 1),
      retryDelay: this.retryDelaySeconds,
      retryBackoff: true,
      retryDelayMax: 300,
    };
  }

  private async startWorker(name: string): Promise<void> {
    const registration = this.registrations.get(name);
    if (!registration) return;
    const boss = await this.boss();
    await this.ensureQueue(boss, name);
    await boss.work<JobEnvelope<unknown>>(
      queueName(name),
      {
        batchSize: 1,
        localConcurrency: registration.concurrency,
        pollingIntervalSeconds: this.pollingIntervalSeconds,
      },
      async (jobs) => {
        for (const job of jobs) {
          try {
            await registration.handler({ workspaceId: job.data.workspaceId, payload: job.data.payload });
          } catch (error) {
            this.log('job failed', name, error, { jobId: job.id, workspaceId: job.data.workspaceId });
            throw error; // pg-boss schedules the retry
          }
        }
      },
    );
  }

  private startTimer(name: string, everySeconds: number): void {
    clearTimeout(this.timers.get(name));
    const periodMs = everySeconds * 1000;
    const tick = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        const boss = await this.boss();
        await this.ensureQueue(boss, name);
        await boss.send(
          queueName(name),
          { workspaceId: null, payload: {} },
          { singletonKey: SCHEDULE_KEY, singletonSeconds: everySeconds, ...this.retryOptions(DEFAULT_ATTEMPTS) },
        );
      } catch (error) {
        if (!this.stopped) this.log('schedule tick failed', name, error);
      }
    };
    // Fire mid-slot so timer jitter cannot put two ticks into one singleton slot.
    const arm = (): void => {
      if (this.stopped) return;
      const now = Date.now();
      let next = Math.floor(now / periodMs) * periodMs + periodMs / 2;
      while (next <= now + 20) next += periodMs;
      this.timers.set(
        name,
        setTimeout(() => {
          void tick();
          arm();
        }, next - now),
      );
    };
    void tick();
    arm();
  }

  private log(msg: string, job: string, error: unknown, extra: Record<string, unknown> = {}): void {
    this.logger.error(JSON.stringify({ msg, job, ...extra, ...describeError(error) }));
  }
}

/** Register in CommonModule in place of the JOB_REGISTRY stub. */
export const jobRegistryProvider: Provider = { provide: JOB_REGISTRY, useClass: PgBossJobRegistry };
