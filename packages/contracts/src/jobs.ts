// Background job contract. The queue driver is an implementation detail of apps/api/common.
// Every job is idempotent and carries the workspace it acts for (or null for platform jobs).
export const JOB_REGISTRY = Symbol.for('muxai.JobRegistry');

export interface JobEnvelope<T> {
  /** `null` only for platform-level maintenance jobs. */
  workspaceId: string | null;
  payload: T;
}

export interface EnqueueOptions {
  /** Jobs with the same key are deduplicated while one is pending. */
  dedupeKey?: string;
  delayMs?: number;
  /** Total attempts including the first. Default 3. */
  attempts?: number;
}

export interface JobHandlerOptions {
  concurrency?: number;
}

export interface JobRegistry {
  /** Register a handler. Handlers run only in the worker process. */
  register<T>(name: string, handler: (job: JobEnvelope<T>) => Promise<void>, opts?: JobHandlerOptions): void;
  /** Enqueue from any process. */
  enqueue<T>(name: string, job: JobEnvelope<T>, opts?: EnqueueOptions): Promise<void>;
  /** Run `name` with an empty platform envelope on a fixed interval (worker process only). */
  schedule(name: string, everySeconds: number): void;
}
