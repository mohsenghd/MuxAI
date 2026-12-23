// Dataset for tests/perf. Owner: ATLAS. Usage: node dist/perf-seed.js <workspaces> <output file>
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { describeError } from './common/logging/redact.ts';
import { runPerfSeed } from './domains/ops/perf/perf-seed.ts';
import { createProcessLogger } from './domains/ops/process-logger.ts';

async function bootstrap(): Promise<void> {
  const [countText, file] = process.argv.slice(2);
  const count = Number(countText);
  if (!Number.isInteger(count) || count < 1 || count > 500 || !file) {
    throw new Error('usage: perf-seed <workspaces 1-500> <output file>');
  }
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: createProcessLogger('warn'),
    abortOnError: false,
  });
  try {
    const dataset = await runPerfSeed(app, count, file);
    process.stdout.write(`perf-seed: ${dataset.workspaces.length} workspaces ready\n`);
  } finally {
    await app.close();
  }
}

bootstrap().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`perf-seed: ${describeError(error)}`);
    process.exit(1);
  },
);
