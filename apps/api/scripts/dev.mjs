// Dev runner: SWC watch build + node --watch. Usage: node scripts/dev.mjs <main|worker>
// Set MUXAI_AGENT=<name> to build into dist-<name> so parallel engineers do not clobber dist/.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const swcCli = path.join(path.dirname(require.resolve('@swc/cli/package.json')), 'bin', 'swc.js');
const entry = process.argv[2] === 'worker' ? 'worker' : 'main';
const outDir = process.env.MUXAI_AGENT ? `dist-${process.env.MUXAI_AGENT}` : 'dist';
const swcArgs = [swcCli, 'src', '-d', outDir, '--strip-leading-paths'];

const first = spawnSync(process.execPath, swcArgs, { stdio: 'inherit' });
if (first.status !== 0) process.exit(first.status ?? 1);

const children = [
  spawn(process.execPath, [...swcArgs, '--watch', '--quiet'], { stdio: 'inherit' }),
  spawn(process.execPath, ['--enable-source-maps', `--watch-path=${outDir}`, `${outDir}/${entry}.js`], {
    stdio: 'inherit',
  }),
];
const stop = () => children.forEach((c) => c.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
children.forEach((c) => c.on('exit', (code) => { if (code && code !== 0) { stop(); process.exitCode = code; } }));
