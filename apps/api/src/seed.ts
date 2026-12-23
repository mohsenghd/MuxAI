// Demo seed entrypoint (third entrypoint next to main.ts and worker.ts). Owner: ATLAS.
// Prints counts, balances and the credentials file path; never a password or an API key.
import 'reflect-metadata';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { findRepoRoot, loadEnv } from '@muxai/config';
import { AppModule } from './app.module.ts';
import { runSeed } from './domains/ops/seed/run-seed.ts';

const say = (line: string): void => void process.stdout.write(`${line}\n`);

async function bootstrap(): Promise<void> {
  if (loadEnv().MUXAI_MODE !== 'demo') {
    say('seed: skipped, demo data is only created with MUXAI_MODE=demo');
    return;
  }
  const credentialsFile = path.join(findRepoRoot(), '.local', 'demo-credentials.txt');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'], abortOnError: false });
  try {
    const report = await runSeed(app, { credentialsFile });
    const { completed, refused, skipped } = report.requests;
    say(`seed: demo requests run ${completed}, refused ${refused}, already present ${skipped}`);
    for (const w of report.workspaces) say(`seed: ${w.id} available ${w.availableUsd} USD, reserved ${w.reservedUsd}`);
    for (const warning of report.warnings) console.warn(`seed: ${warning}`);
    say(`seed: demo sign-in credentials are in ${credentialsFile}`);
    if (report.reconciliationDifferences > 0) {
      console.error(`seed: ledger reconciliation found ${report.reconciliationDifferences} difference(s)`);
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

bootstrap().then(
  () => process.exit(process.exitCode ?? 0),
  (error: unknown) => {
    console.error(error instanceof Error ? `seed: ${error.message}` : error);
    process.exit(1);
  },
);
