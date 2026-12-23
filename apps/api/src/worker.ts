// Worker entrypoint: same modules as the API, no HTTP listener. Owner: ATLAS.
// Domains register job handlers through the JobRegistry; handlers run only in this process.
import 'reflect-metadata';
import { existsSync, rmSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';
import { describeError } from './common/logging/redact.ts';
import { createProcessLogger } from './domains/ops/process-logger.ts';

const log = (msg: string, extra: Record<string, unknown> = {}): void => {
  console.warn(JSON.stringify({ time: new Date().toISOString(), proc: 'worker', msg, ...extra }));
};

async function bootstrap(): Promise<void> {
  process.env.MUXAI_PROCESS_ROLE = 'worker';
  const env = loadEnv();
  const app = await NestFactory.createApplicationContext(AppModule, { logger: createProcessLogger(env.LOG_LEVEL) });

  let stopping = false;
  const shutdown = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    log('stopping', { reason });
    app.close().then(
      () => {
        log('stopped');
        process.exit(0);
      },
      (error: unknown) => {
        log('shutdown failed', { error: error instanceof Error ? error.name : typeof error });
        process.exit(1);
      },
    );
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => shutdown(signal));

  // Windows cannot deliver a signal to a detached background process, so scripts/stop.ps1
  // requests a graceful shutdown by creating this file.
  const stopFile = process.env.MUXAI_STOP_FILE;
  let watcher: NodeJS.Timeout | undefined;
  if (stopFile) {
    rmSync(stopFile, { force: true });
    watcher = setInterval(() => {
      if (!existsSync(stopFile)) return;
      clearInterval(watcher);
      rmSync(stopFile, { force: true });
      shutdown('stop-file');
    }, 500);
  }
  // Keeps the process alive even when no job handler is registered yet.
  if (!watcher) setInterval(() => undefined, 60_000);
  log('started', { pid: process.pid });
}

bootstrap().catch((error: unknown) => {
  console.error(describeError(error));
  process.exit(1);
});
