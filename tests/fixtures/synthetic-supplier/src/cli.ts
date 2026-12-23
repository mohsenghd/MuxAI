// Runs the SYNTHETIC supplier as its own process (demo mode and tests only, loopback only).
//   node tests/fixtures/synthetic-supplier/src/cli.ts --port 4500
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startSyntheticSupplier } from './server.ts';
import { DEFAULT_CONTROL_TOKEN } from './types.ts';

try {
  const { values } = parseArgs({
    options: { port: { type: 'string' }, host: { type: 'string' } },
  });
  // Same rule as the API: variables that are already set win over the repository's .env.
  const dotEnv = path.join(import.meta.dirname, '../../../../.env');
  if (existsSync(dotEnv)) process.loadEnvFile(dotEnv);
  if (process.env.MUXAI_MODE === 'live') {
    throw new Error('MUXAI_MODE=live: the synthetic supplier never runs in live mode.');
  }
  const port = Number(values.port ?? '4500');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port is invalid');
  const supplier = await startSyntheticSupplier({
    port,
    host: values.host ?? '127.0.0.1',
    controlToken: process.env.SYNTHETIC_SUPPLIER_CONTROL_TOKEN || DEFAULT_CONTROL_TOKEN,
  });
  console.log(`SYNTHETIC supplier (not a real provider) listening on ${supplier.url}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void supplier.close().then(() => process.exit(0)));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
