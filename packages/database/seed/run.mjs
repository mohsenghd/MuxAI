// Launcher for the demo seed (apps/api/src/seed.ts, built). The seed goes through the
// application's services, so it lives in the API; nothing here touches the database.
// Usage: node packages/database/seed/run.mjs   (after the API has been built)
// Its output (which holds no password or key) is also appended to .data/logs/seed.log, so a failed
// first run can still be read after a second run has succeeded.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const suffix = process.env.MUXAI_AGENT ? `-${process.env.MUXAI_AGENT}` : '';
const entry = path.join(root, 'apps', 'api', `dist${suffix}`, 'seed.js');
if (!fs.existsSync(entry)) {
  console.error(`seed: ${entry} is missing; build the API first (pnpm --filter @muxai/api run build)`);
  process.exit(1);
}

const logDir = path.join(root, '.data', `logs${suffix}`);
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'seed.log');
fs.appendFileSync(logFile, `\n=== seed started ${new Date().toISOString()}\n`);

const child = spawn(process.execPath, ['--enable-source-maps', entry], {
  cwd: path.join(root, 'apps', 'api'),
  stdio: ['inherit', 'pipe', 'pipe'],
});
for (const [stream, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  stream.on('data', (chunk) => {
    target.write(chunk);
    fs.appendFileSync(logFile, chunk);
  });
}
// "close" (not "exit"): all output has been read by then.
child.on('close', (code, signal) => {
  fs.appendFileSync(logFile, `=== seed ended: ${signal ?? `exit ${code}`}\n`);
  process.exitCode = code ?? 1;
});
