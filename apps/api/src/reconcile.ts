// Reconciliations for scripts/verify.ps1 and the test harnesses. Owner: ATLAS.
// Runs the domains' own checks against the configured database: the customer ledger (billing), the
// procurement book (supply economics), the capacity invariants (supply capacity) and the supplier
// account identities (supply inventory: no two live accounts with one key or reference; IDs only).
// Usage: node reconcile.js [ledger] [procurement] [capacity] [inventory]   (no argument = all)
// One summary line per check: "reconcile: <check>: <n> difference(s)" or "...: could not run".
// Exit code: 0 no differences, 1 differences found, 2 a check could not run.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { createProcessLogger } from './domains/ops/process-logger.ts';
import { ReconciliationService } from './domains/billing/ledger/reconciliation.service.ts';
import { CapacityInvariantsService } from './domains/supply/capacity/capacity-invariants.service.ts';
import { ProcurementReconciliationService } from './domains/supply/economics/procurement-reconciliation.service.ts';
import { IdentityService } from './domains/supply/inventory/identity.service.ts';

const CHECKS = ['ledger', 'procurement', 'capacity', 'inventory'] as const;
type Check = (typeof CHECKS)[number];

const say = (line: string): void => void process.stdout.write(`reconcile: ${line}\n`);

async function bootstrap(): Promise<number> {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(CHECKS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    console.error(`reconcile: unknown check ${unknown.join(', ')}; known: ${CHECKS.join(', ')}`);
    return 2;
  }
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: createProcessLogger('error'),
    abortOnError: false,
  });
  const run: Record<Check, () => Promise<unknown[]>> = {
    ledger: () => app.get(ReconciliationService, { strict: false }).findDifferences(),
    procurement: () =>
      app.get(ProcurementReconciliationService, { strict: false }).findDifferences(),
    capacity: () => app.get(CapacityInvariantsService, { strict: false }).check(),
    // Throws when the identity key cannot be opened: then nothing can be compared.
    inventory: () => app.get(IdentityService, { strict: false }).check(),
  };
  let code = 0;
  try {
    for (const name of asked.length > 0 ? (asked as Check[]) : CHECKS) {
      try {
        const differences = await run[name]();
        for (const difference of differences.slice(0, 20))
          say(`${name}: ${JSON.stringify(difference)}`);
        say(`${name}: ${differences.length} difference(s)`);
        if (differences.length > 0) code = Math.max(code, 1);
      } catch (error) {
        say(`${name}: could not run (${error instanceof Error ? error.name : typeof error})`);
        code = 2;
      }
    }
    return code;
  } finally {
    await app.close();
  }
}

bootstrap().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(
      `reconcile: could not run: ${error instanceof Error ? error.name : typeof error}`,
    );
    process.exit(2);
  },
);
