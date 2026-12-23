// Scenario (a): kill the API in the middle of a streamed /v1/chat/completions, restart it, let
// the worker sweep, and check the money.
//   node tests/chaos/kill-api-midstream.mjs [--name chaos] [--api-port 4148] [--push]
// With --supply the request goes through supply routing to the SYNTHETIC supplier (a local
// fixture, not a real provider), and its capacity reservation has to be recovered too.
import { scenario } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

const SUPPLY_MODEL = 'synthetic-chat-small';
const ROUTE_TIMEOUT_MS = 30_000;

await scenario('kill-api-midstream', { supply: { type: 'boolean', default: false } }, async (h) => {
  const { supply } = h.options;
  const model = supply ? SUPPLY_MODEL : undefined;
  await h.prepare({ supply });
  await h.startApi();
  await h.setHoldTtl();
  if (supply) {
    // A capacity reservation lives as long as the route may take, plus a minute.
    const call = await h.operator();
    const res = await call('PATCH', '/api/admin/routes/route_synthetic_chat_small', {
      totalTimeoutMs: ROUTE_TIMEOUT_MS,
    });
    if (res.status !== 200) throw new Error(`route timeout: HTTP ${res.status}`);
    await h.supplier.faults({ chunkDelayMs: 300 });
  }
  const hold = await h.killApiMidStream({ model });
  if (supply) {
    const rows = await capacityOf(h, hold.requestId);
    if (rows.length !== 1 || rows[0].state !== 'HELD') {
      throw new Error(`expected one HELD capacity reservation, found ${JSON.stringify(rows)}`);
    }
    h.note('1 HELD capacity reservation on a synthetic account');
    await h.supplier.faults({});
  }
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
  if (supply) {
    const [taken] = await h.waitFor('the capacity sweeper takes its hold', 180, async () => {
      const rows = await capacityOf(h, hold.requestId);
      return rows[0].state !== 'HELD' && rows;
    });
    h.note(`after the capacity sweep: capacity reservation ${taken.state}`);
  }
  await h.resolveParkedHolds();
  await noteUnfinishedRequests(h);
  const next = await h.chat({ content: 'After the restart.', stream: false, model });
  if (next.status !== 200) throw new Error(`a new request failed: HTTP ${next.status}`);
  h.note('a new request is served after the restart');
  return checkInvariants(h);
});

function capacityOf(h, requestId) {
  return h.query(
    'SELECT state::text AS state FROM supply_capacity_reservations WHERE request_id = $1',
    [requestId],
  );
}
