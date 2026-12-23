// Launcher for the demo seed (apps/api/src/seed.ts, built). The seed goes through the
// application's services, so it lives in the API; nothing here touches the database.
// Usage: node packages/database/seed/run.mjs   (after the API has been built)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dist = process.env.MUXAI_AGENT ? `dist-${process.env.MUXAI_AGENT}` : 'dist';
const entry = path.join(root, 'apps', 'api', dist, 'seed.js');
if (!fs.existsSync(entry)) {
  console.error(`seed: ${entry} is missing; build the API first (pnpm --filter @muxai/api run build)`);
  process.exit(1);
}
const result = spawnSync(process.execPath, ['--enable-source-maps', entry], {
  cwd: path.join(root, 'apps', 'api'),
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
