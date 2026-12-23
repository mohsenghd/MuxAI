// Scenario (c): restart PostgreSQL and the Redis-compatible server under light load. It stops the
// data services, so it runs ONLY in an installation with its own PostgreSQL and Garnet (an
// isolated copy), never against the shared ports.
//   node tests/chaos/restart-data.mjs [--name chaos] [--api-port 4148] [--push]
import path from 'node:path';
import { CannotRun, Failed, HOLD_TTL_SECONDS, root, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

await scenario('restart-data', {}, async (h) => {
  const ports = [h.dotEnv.MUXAI_PG_PORT ?? '54320', h.dotEnv.MUXAI_REDIS_PORT ?? '63790'];
  if (ports[0] === '54320' || ports[1] === '63790') {
    throw new CannotRun(
      'this installation uses the shared data-service ports; run it in an isolated copy whose ' +
        '.env sets its own MUXAI_PG_PORT and MUXAI_REDIS_PORT',
    );
  }
  const services = path.join(root, 'infra', 'local', 'services.mjs');
  await h.prepare();
  await h.startApi();
  await h.startWorker();
  await h.setHoldTtl();

  const tally = { ok: 0, failed: 0 };
  let loading = true;
  const load = Promise.all(
    [0, 1].map(async (client) => {
      while (loading) {
        try {
          const response = await h.chat({
            key: client,
            content: 'Light load. [[demo:tokens=60]] [[demo:chunk_delay=50]]',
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
  h.required('services-stop', [services, 'stop']);
  h.note('PostgreSQL and Garnet stopped');
  await sleep(5_000);
  h.required('services-start', [services, 'start']);
  h.note('PostgreSQL and Garnet started');
  await h.waitFor('the API is ready again', 90, async () => {
    return (await fetch(`${h.api}/health/ready`)).status === 200;
  });
  const okAtReturn = tally.ok;
  await sleep(15_000);
  loading = false;
  await load;
  h.note(`load: ${tally.ok} ok, ${tally.failed} failed (failures during the outage are expected)`);
  if (tally.ok <= okAtReturn) throw new Failed('no request succeeded after the services returned');
  if (!h.alive('api')) throw new Failed('the API process exited during the restart');
  if (!h.alive('worker')) throw new Failed('the worker process exited during the restart');

  await sleep((HOLD_TTL_SECONDS + 75) * 1000);
  await h.resolveParkedHolds();
  await noteUnfinishedRequests(h);
  const next = await h.chat({ content: 'After the restart.', stream: false });
  if (next.status !== 200) throw new Failed(`a new request failed: HTTP ${next.status}`);
  return checkInvariants(h);
});
