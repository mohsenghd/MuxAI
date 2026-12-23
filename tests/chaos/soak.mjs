// Soak (H11): moderate load for N minutes, then the invariant probes and a summary.
//   node tests/chaos/soak.mjs --minutes 30 [--supply] [--clients 5] [--name chaos] [--api-port 4148]
// With --supply every request goes through supply routing to the SYNTHETIC supplier (a local
// fixture, not a real provider). Refused = HTTP 4xx, failed = 5xx, a broken stream or no answer.
// The resident memory of the API and the worker is sampled every minute, and their log lines at
// warning level or above are counted.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Failed, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants } from './lib/probes.mjs';

const extra = {
  minutes: { type: 'string', default: '30' },
  clients: { type: 'string', default: '5' },
  supply: { type: 'boolean', default: false },
};

const run = promisify(execFile);
/** Resident memory in MiB, or null when it cannot be read. */
async function residentMiB(pid) {
  try {
    if (process.platform === 'win32') {
      const command = `(Get-Process -Id ${pid}).WorkingSet64`;
      const { stdout } = await run('powershell', ['-NoProfile', '-Command', command]);
      return Math.round(Number(stdout.trim()) / 2 ** 20);
    }
    const { stdout } = await run('ps', ['-o', 'rss=', '-p', String(pid)]);
    return Math.round(Number(stdout.trim()) / 1024);
  } catch {
    return null;
  }
}

/** pino levels: 40 warn, 50 error, 60 fatal. */
function logProblems(file) {
  const found = new Map();
  for (const line of fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!(entry.level >= 40)) continue;
    const label = `${entry.level >= 50 ? 'error' : 'warn'} ${entry.context ?? ''}: ${String(entry.msg).slice(0, 160)}`;
    found.set(label, (found.get(label) ?? 0) + 1);
  }
  return found;
}

await scenario('soak', extra, async (h) => {
  const minutes = Number(h.options.minutes);
  const clients = Number(h.options.clients);
  if (!(minutes > 0) || !Number.isInteger(clients) || clients < 1) {
    throw new Failed('--minutes must be positive and --clients a positive whole number');
  }
  const { supply } = h.options;
  const model = supply ? 'synthetic-chat-small' : 'muxai-demo-small';
  await h.prepare({ workspaces: 10, supply });
  await h.startApi();
  await h.startWorker();
  const memory = async () => ({
    api: await residentMiB(h.children.get('api').pid),
    worker: await residentMiB(h.children.get('worker').pid),
  });
  const samples = [await memory()];
  h.note(`memory at start, MiB: ${JSON.stringify(samples[0])}`);

  const latencies = [];
  const errors = new Map();
  let requests = 0;
  let refused = 0;
  let peakReserved = 0n;
  const end = Date.now() + minutes * 60_000;
  const client = async (index) => {
    for (let turn = index; Date.now() < end; turn += 1) {
      const stream = turn % 2 === 0;
      const started = performance.now();
      requests += 1;
      let error;
      try {
        const response = await h.chat({
          model,
          key: turn,
          content: 'Soak request. [[demo:tokens=60]] [[demo:latency=100]]',
          stream,
          signal: AbortSignal.timeout(60_000),
        });
        const text = await response.text();
        if (!response.ok) {
          if (response.status < 500) refused += 1;
          let code;
          try {
            code = JSON.parse(text).error?.code;
          } catch {
            code = undefined;
          }
          error = `HTTP ${response.status}${code ? ` ${code}` : ''}`;
        } else if (stream && !text.includes('[DONE]')) error = 'stream did not finish';
      } catch (e) {
        error = e.cause?.code ?? e.name;
      }
      if (error) errors.set(error, (errors.get(error) ?? 0) + 1);
      else latencies.push(performance.now() - started);
      await sleep(250);
    }
  };
  const progress = (async () => {
    let next = Date.now() + 60_000;
    while (Date.now() < end) {
      await sleep(2_000);
      const reserved = BigInt(await h.walletReserved());
      if (reserved > peakReserved) peakReserved = reserved;
      if (Date.now() >= next) {
        next += 60_000;
        const now = await memory();
        samples.push(now);
        h.note(
          `${requests} requests, ${errors.size} kinds of error, memory MiB ${JSON.stringify(now)}`,
        );
      }
      if (!h.alive('api') || !h.alive('worker')) throw new Failed('a service process exited');
    }
  })();
  h.note(`load: ${clients} clients for ${minutes} min`);
  await Promise.all([progress, ...Array.from({ length: clients }, (_, i) => client(i))]);
  await h.waitFor('the last settlements', 30, async () => (await h.walletReserved()) === '0');

  const sorted = latencies.sort((a, b) => a - b);
  const at = (p) => Math.round(sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0);
  const failed = [...errors.values()].reduce((a, b) => a + b, 0);
  const open = await h.holds();
  h.note(
    `summary: ${requests} requests, ${failed} errors ${JSON.stringify([...errors])}, ` +
      `p50 ${at(50)} ms, p95 ${at(95)} ms, open holds ${open.length}, ` +
      `peak reserved ${peakReserved} nUSD`,
  );
  samples.push(await memory());
  const peak = (name) => Math.max(...samples.map((sample) => sample[name] ?? 0));
  h.note(
    `served ${sorted.length}, refused ${refused}, failed ${failed - refused}; memory MiB at end ` +
      `${JSON.stringify(samples.at(-1))}, peak api ${peak('api')}, worker ${peak('worker')}`,
  );
  const requestLog = await h.query(
    `SELECT status::text AS status, settlement::text AS settlement, count(*)::int AS n
       FROM gateway_requests GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  h.note(`request log: ${JSON.stringify(requestLog)}`);
  if (supply) {
    const states = await h.query(
      `SELECT a.display_name AS account, r.state::text AS state, count(*)::int AS n
         FROM supply_capacity_reservations r JOIN supply_accounts a ON a.id = r.account_id
        GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    h.note(`capacity reservations: ${JSON.stringify(states)}`);
  }
  for (const name of ['api', 'worker', 'supplier']) {
    if (name === 'supplier' && !supply) continue;
    const problems = logProblems(path.join(h.logDir, `${name}.log`));
    h.note(`${name}.log, warnings and errors: ${problems.size === 0 ? 'none' : ''}`);
    for (const [label, count] of problems) h.note(`  x${count} ${label}`);
  }
  const probes = await checkInvariants(h);
  if (failed > 0 || open.length > 0) {
    throw new Failed(`${failed} request errors, ${open.length} open holds; ${probes}`);
  }
  return `${requests} requests, 0 errors, p95 ${at(95)} ms, 0 open holds; ${probes}`;
});
