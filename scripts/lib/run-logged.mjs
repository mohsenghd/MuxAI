// Runs one Node service with stdout/stderr in a log file. start.ps1 launches this through the
// shell so background services never inherit (and hold open) the caller's console handles.
// Usage: node run-logged.mjs <logFile> <script> [args...]
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [logFile, ...command] = process.argv.slice(2);
const log = fs.openSync(logFile, 'w');
const child = spawn(process.execPath, command, { stdio: ['ignore', log, log], windowsHide: true });
child.on('error', (error) => {
  fs.writeSync(log, `launcher: ${error.message}\n`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 1));
