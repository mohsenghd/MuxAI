// Scenario (c): restart PostgreSQL and the Redis-compatible server under light load through supply
// routing to the SYNTHETIC supplier (a local fixture). It starts its OWN PostgreSQL and Garnet on
// their own ports and data directory and stops only those, never the shared data services.
//   node tests/chaos/restart-data.mjs [--name chaos] [--api-port 4148] [--pg-port 4143]
//     [--redis-port 4144]
import { Failed, HOLD_TTL_SECONDS, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

const MODEL = 'synthetic-chat-small';
const ROUTE_TIMEOUT_MS = 30_000;
const options = {
  'pg-port': { type: 'string', default: '4143' },
  'redis-port': { type: 'string', default: '4144' },
};

await scenario('restart-data', options, async (h) => {
  await h.startPrivateData({
    pgPort: Number(h.options['pg-port']),
    redisPort: Number(h.options['redis-port']),
  });
  await h.prepare({ supply: true });
  await h.startApi();
  await h.startWorker();
  await h.setHoldTtl();
  await h.setSyntheticRouteTimeout(ROUTE_TIMEOUT_MS);
  await h.supplier.faults({ chunkDelayMs: 100 });

  const tally = { ok: 0, failed: 0 };
  let loading = true;
  const load = Promise.all(
    [0, 1, 2].map(async (client) => {
      while (loading) {
        try {
          const response = await h.chat({
            key: client,
            model: MODEL,
            content: 'Light load while the data services restart.',
            maxTokens: 40,
            signal: AbortSignal.timeout(30_000),
          });
          const text = await response.text();
          tally[response.ok && text.includes('[DONE]') ? 'ok' : 'failed'] += 1;
        } catch {
          tally.failed += 1;
        }
        await sleep(200);
      }
    }),
  );
  await sleep(10_000);
  h.note(`before the restart: ${tally.ok} ok, ${tally.failed} failed`);
  if (tally.ok === 0) throw new Failed('no request succeeded before the restart');
  await h.stopData();
  await sleep(5_000);
  await h.startData();
  await h.waitFor('the API is ready again', 90, async () => {
    return (await fetch(`${h.api}/health/ready`)).status === 200;
  });
  const okAtReturn = tally.ok;
  await sleep(20_000);
  loading = false;
  await load;
  h.note(`load: ${tally.ok} ok, ${tally.failed} failed (failures during the outage are expected)`);
  if (tally.ok <= okAtReturn) throw new Failed('no request succeeded after the services returned');
  if (!h.alive('api')) throw new Failed('the API process exited during the restart');
  if (!h.alive('worker')) throw new Failed('the worker process exited during the restart');
  await h.supplier.faults({});

  h.note(`waiting for the holds to expire (customer ${HOLD_TTL_SECONDS} s, capacity 90 s)`);
  await h.waitFor('no hold is still HELD', 240, async () => {
    const [capacity] = await h.query(
      `SELECT count(*)::int AS n FROM supply_capacity_reservations WHERE state = 'HELD'`,
    );
    return capacity.n === 0 && (await h.holds(`status = 'HELD'`)).length === 0;
  });
  await h.resolveParkedHolds();
  await noteUnfinishedRequests(h);
  const next = await h.chat({ content: 'After the restart.', stream: false, model: MODEL });
  if (next.status !== 200) throw new Failed(`a new request failed: HTTP ${next.status}`);
  h.note('a new request is served after the restart');
  return checkInvariants(h);
});
