// Scenario (a): kill the API in the middle of a streamed /v1/chat/completions, restart it, let
// the worker sweep, and check the money.
//   node tests/chaos/kill-api-midstream.mjs [--name chaos] [--api-port 4148] [--push]
import { scenario } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

await scenario('kill-api-midstream', {}, async (h) => {
  await h.prepare();
  await h.startApi();
  await h.setHoldTtl();
  const hold = await h.killApiMidStream();
  await h.startApi();
  await h.startWorker();
  const [swept] = await h.waitFor('the sweeper takes the expired hold', 180, async () => {
    const rows = await h.holds(`id = '${hold.id}' AND status <> 'HELD'`);
    return rows.length > 0 && rows;
  });
  h.note(
    `after the sweep: reservation ${swept.status} (${swept.reason}), wallet reserved ` +
      `${await h.walletReserved()} nUSD (a dispatched request's hold waits for an operator)`,
  );
  if (swept.status !== 'RECONCILE') throw new Error(`expected RECONCILE, found ${swept.status}`);
  await h.resolveParkedHolds();
  await noteUnfinishedRequests(h);
  const next = await h.chat({ content: 'After the restart.', stream: false });
  if (next.status !== 200) throw new Error(`a new request failed: HTTP ${next.status}`);
  h.note('a new request is served after the restart');
  return checkInvariants(h);
});
