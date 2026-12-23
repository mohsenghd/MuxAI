// Ledger reconciliation for scripts/verify.ps1. Owner: ATLAS.
// Runs the billing domain's ReconciliationService against the configured database.
// Exit code: 0 no differences, 1 differences found, 2 the check could not run.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { createProcessLogger } from './domains/ops/process-logger.ts';
import { ReconciliationService } from './domains/billing/ledger/reconciliation.service.ts';

async function bootstrap(): Promise<number> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: createProcessLogger('error'),
    abortOnError: false,
  });
  try {
    const differences = await app.get(ReconciliationService, { strict: false }).findDifferences();
    for (const difference of differences.slice(0, 20)) {
      process.stdout.write(`reconcile: ${JSON.stringify(difference)}\n`);
    }
    process.stdout.write(`reconcile: ${differences.length} difference(s)\n`);
    return differences.length === 0 ? 0 : 1;
  } finally {
    await app.close();
  }
}

bootstrap().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`reconcile: could not run: ${error instanceof Error ? error.name : typeof error}`);
    process.exit(2);
  },
);
