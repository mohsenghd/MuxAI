// Soak (H11): moderate load for N minutes, then the invariant probes and a summary.
//   node tests/chaos/soak.mjs --minutes 30 [--clients 5] [--name chaos] [--api-port 4148] [--push]
import { Failed, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants } from './lib/probes.mjs';

const extra = {
  minutes: { type: 'string', default: '30' },
  clients: { type: 'string', default: '5' },
};

await scenario('soak', extra, async (h) => {
  const minutes = Number(h.options.minutes);
  const clients = Number(h.options.clients);
  if (!(minutes > 0) || !Number.isInteger(clients) || clients < 1) {
    throw new Failed('--minutes must be positive and --clients a positive whole number');
  }
  await h.prepare({ workspaces: 10 });
  await h.startApi();
  await h.startWorker();

  const latencies = [];
  const errors = new Map();
  let requests = 0;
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
          key: turn,
          content: 'Soak request. [[demo:tokens=60]] [[demo:latency=100]]',
          stream,
          signal: AbortSignal.timeout(60_000),
        });
        const text = await response.text();
        if (!response.ok) error = `HTTP ${response.status}`;
        else if (stream && !text.includes('[DONE]')) error = 'stream did not finish';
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
        h.note(`${requests} requests, ${errors.size} kinds of error`);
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
  const probes = await checkInvariants(h);
  if (failed > 0 || open.length > 0) {
    throw new Failed(`${failed} request errors, ${open.length} open holds; ${probes}`);
  }
  return `${requests} requests, 0 errors, p95 ${at(95)} ms, 0 open holds; ${probes}`;
});
