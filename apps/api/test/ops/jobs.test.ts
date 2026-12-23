// Integration tests against real PostgreSQL. Run with a private database:
//   node packages/database/scripts/test-db.mjs atlas --push
//   DATABASE_URL=<printed url> REDIS_KEY_PREFIX=atlas: pnpm --filter @muxai/api exec vitest run test/ops
import { Global, Logger, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { loadEnv, type Env } from '@muxai/config';
import { JOB_REGISTRY, type JobEnvelope } from '@muxai/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import {
  JOB_REGISTRY_OPTIONS,
  PgBossJobRegistry,
  jobRegistryProvider,
  queueName,
} from '../../src/common/jobs/index.ts';
import { createProcessLogger } from '../../src/domains/ops/process-logger.ts';
import { ENV, PROCESS_ROLE, type ProcessRole } from '../../src/common/tokens.ts';

const SCHEMA = 'pgboss_atlas_test';
const env: Env = loadEnv();
const modules: TestingModule[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = (fn: () => void, timeout = 20_000) => vi.waitFor(fn, { timeout, interval: 50 });

async function boot(role: ProcessRole, register?: (r: PgBossJobRegistry) => void): Promise<PgBossJobRegistry> {
  @Global()
  @Module({
    providers: [
      { provide: ENV, useValue: env },
      { provide: PROCESS_ROLE, useValue: role },
      { provide: JOB_REGISTRY_OPTIONS, useValue: { schema: SCHEMA, pollingIntervalSeconds: 0.5, retryDelaySeconds: 1 } },
      jobRegistryProvider,
    ],
    exports: [JOB_REGISTRY],
  })
  class JobsTestModule {}
  const moduleRef = await Test.createTestingModule({ imports: [JobsTestModule] }).compile();
  const registry = moduleRef.get<PgBossJobRegistry>(JOB_REGISTRY);
  register?.(registry);
  await moduleRef.init(); // runs onApplicationBootstrap
  modules.push(moduleRef);
  return registry;
}

async function dropSchema(): Promise<void> {
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  await client.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await client.end();
}

describe('pg-boss JobRegistry', () => {
  beforeAll(async () => {
    if (!/\/muxai_test_/.test(env.DATABASE_URL)) {
      console.warn('jobs.test: not a muxai_test_* database; only the private schema is touched');
    }
    await dropSchema();
  });
  afterEach(async () => {
    while (modules.length) await modules.pop()!.close();
  });
  afterAll(dropSchema);

  it('delivers the envelope to a handler', async () => {
    const seen: JobEnvelope<{ n: number }>[] = [];
    const registry = await boot('worker', (r) => r.register<{ n: number }>('t:deliver', async (job) => void seen.push(job)));
    await registry.enqueue('t:deliver', { workspaceId: 'ws_1', payload: { n: 1 } });
    await waitFor(() => expect(seen).toEqual([{ workspaceId: 'ws_1', payload: { n: 1 } }]));
  });

  it('deduplicates pending jobs by key but never jobs without a key', async () => {
    const api = await boot('api');
    for (let i = 0; i < 3; i += 1) await api.enqueue('t.dedupe', { workspaceId: null, payload: i }, { dedupeKey: 'k' });
    await api.enqueue('t.dedupe', { workspaceId: null, payload: 'x' });
    await api.enqueue('t.dedupe', { workspaceId: null, payload: 'y' });
    const depth = (await api.queueDepth()).find((q) => q.queue === queueName('t.dedupe'));
    expect(depth).toMatchObject({ waiting: 3, active: 0, failed: 0 });
    // Nothing has run them: no last run, and the lag is how long they have been due.
    expect(depth).toMatchObject({ lastRunAt: null, lastFailedAt: null });
    await sleep(1100);
    const later = (await api.queueDepth()).find((q) => q.queue === queueName('t.dedupe'));
    expect(later?.lagSeconds).toBeGreaterThanOrEqual(1);
  });

  it('does not run handlers or schedules in the api process; a worker picks the job up later', async () => {
    const apiRuns: unknown[] = [];
    const api = await boot('api', (r) => {
      r.register('t.role', async (job) => void apiRuns.push(job.payload));
      r.schedule('t.role.tick', 1);
    });
    await api.enqueue('t.role', { workspaceId: null, payload: 'later' });
    await sleep(2000);
    expect(apiRuns).toEqual([]);
    expect((await api.queueDepth()).find((q) => q.queue === 't.role.tick')).toBeUndefined();

    const workerRuns: unknown[] = [];
    await boot('worker', (r) => r.register('t.role', async (job) => void workerRuns.push(job.payload)));
    await waitFor(() => expect(workerRuns).toEqual(['later']));
    expect(apiRuns).toEqual([]);
  });

  it('honours delayMs', async () => {
    let ranAt = 0;
    const registry = await boot('worker', (r) => r.register('t.delay', async () => void (ranAt = Date.now())));
    const sentAt = Date.now();
    await registry.enqueue('t.delay', { workspaceId: null, payload: 0 }, { delayMs: 2000 });
    await waitFor(() => expect(ranAt).toBeGreaterThan(0));
    expect(ranAt - sentAt).toBeGreaterThanOrEqual(1900);
  });

  it('retries a failing job until it succeeds and never logs the payload', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      logged.push(String(chunk));
      return true;
    });
    let calls = 0;
    try {
      const registry = await boot('worker', (r) =>
        r.register('t.retry', async () => {
          calls += 1;
          if (calls < 2) throw new Error('boom SECRET-PAYLOAD');
        }),
      );
      await registry.enqueue('t.retry', { workspaceId: 'ws_retry', payload: 'SECRET-PAYLOAD' }, { attempts: 3 });
      await waitFor(() => expect(calls).toBe(2));
    } finally {
      spy.mockRestore();
    }
    const text = logged.join('');
    expect(text).toContain('t.retry');
    expect(text).toContain('ws_retry');
    expect(text).not.toContain('SECRET-PAYLOAD');
  });

  it('writes job failures through the redacting process logger, without the payload', async () => {
    const lines: string[] = [];
    let calls = 0;
    const registry = await boot('worker', (r) =>
      r.register<{ prompt: string }>('t.redact', async (job) => {
        calls += 1;
        // Errors often quote their input, so neither payload nor message may be logged.
        throw new Error(`cannot process ${job.payload.prompt}`);
      }),
    );
    // The logger worker.ts installs; set after boot because the testing module replaces it.
    const logger = createProcessLogger('info', { write: (line: string) => void lines.push(line) });
    Logger.overrideLogger(logger);
    try {
      await registry.enqueue('t.redact', { workspaceId: 'ws_redact', payload: { prompt: 'PAYLOAD-MARKER' } }, { attempts: 1 });
      await waitFor(() => expect(lines.join('')).toContain('t.redact'));
      logger.error('upstream said: Authorization Bearer abcdef0123456789');
    } finally {
      Logger.overrideLogger(false);
    }
    const output = lines.join('');
    expect(calls).toBe(1);
    expect(output).toContain('ws_redact');
    expect(output).not.toContain('PAYLOAD-MARKER');
    expect(output).not.toContain('abcdef0123456789');
    expect(JSON.parse(lines[0] as string)).toMatchObject({ context: 'Jobs' });
  });

  it('gives up after the configured attempts without blocking the queue', async () => {
    const done: string[] = [];
    let poisonCalls = 0;
    const registry = await boot('worker', (r) =>
      r.register<string>('t.poison', async (job) => {
        if (job.payload === 'poison') {
          poisonCalls += 1;
          throw new Error('always');
        }
        done.push(job.payload);
      }),
    );
    await registry.enqueue('t.poison', { workspaceId: null, payload: 'poison' }, { attempts: 2 });
    await registry.enqueue('t.poison', { workspaceId: null, payload: 'good' });
    await waitFor(() => expect(done).toEqual(['good']), 5000);
    await waitFor(async () => {
      const depth = (await registry.queueDepth()).find((q) => q.queue === 't.poison');
      expect(depth).toMatchObject({ failed: 1, waiting: 0, active: 0, lagSeconds: 0 });
      expect(Date.parse(depth?.lastFailedAt ?? '')).not.toBeNaN();
      expect(Date.parse(depth?.lastRunAt ?? '')).not.toBeNaN();
    });
    expect(poisonCalls).toBe(2);
  });

  it('runs a schedule repeatedly with a platform envelope', async () => {
    const ticks: JobEnvelope<unknown>[] = [];
    await boot('worker', (r) => {
      r.register('t.tick', async (job) => void ticks.push(job));
      r.schedule('t.tick', 1);
    });
    await waitFor(() => expect(ticks.length).toBeGreaterThanOrEqual(3));
    expect(ticks[0]).toEqual({ workspaceId: null, payload: {} });
  });

  it('rejects unimplemented drivers', () => {
    expect(() => new PgBossJobRegistry({ ...env, QUEUE_DRIVER: 'bullmq' }, 'api')).toThrow(/not implemented/);
  });
});
