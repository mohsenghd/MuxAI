// The API is killed after the capacity reservation and before anything was sent to the supplier.
// Both holds must be given back by the sweepers alone: nothing was dispatched.
//   node tests/chaos/kill-api-before-dispatch.mjs [--name chaos] [--api-port 4148] [--push]
// The request is stopped between the two steps by locking the credential table of this private
// database. SYNTHETIC supplier (a local fixture, not a real provider).
import { createRequire } from 'node:module';
import path from 'node:path';
import { Failed, root, scenario } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

const { Client } = createRequire(path.join(root, 'package.json'))('pg');
const MODEL = 'synthetic-chat-small';
const ROUTE_TIMEOUT_MS = 30_000;

await scenario('kill-api-before-dispatch', {}, async (h) => {
  await h.prepare({ supply: true });
  await h.startApi();
  await h.setHoldTtl();
  await h.setSyntheticRouteTimeout(ROUTE_TIMEOUT_MS);
  const dispatches = async () =>
    (await h.supplier.state()).accounts.reduce((sum, a) => sum + a.accepted, 0);

  const lock = new Client({ connectionString: h.databaseUrl });
  await lock.connect();
  let requestId;
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE supply_credentials IN ACCESS EXCLUSIVE MODE');
    const pending = h.chat({ model: MODEL, content: 'Never sent.' }).then(
      () => 'answered',
      () => 'broken',
    );
    const [held] = await h.waitFor(
      'a capacity reservation that is not dispatched',
      30,
      async () => {
        const rows = await h.query(
          `SELECT request_id AS "requestId" FROM supply_capacity_reservations
          WHERE state = 'HELD' AND dispatched_at IS NULL`,
        );
        return rows.length > 0 && rows;
      },
    );
    requestId = held.requestId;
    const holds = await h.holds(`status = 'HELD'`);
    if (holds.length !== 1)
      throw new Failed(`expected one HELD customer hold, found ${holds.length}`);
    h.note('1 customer hold and 1 capacity reservation HELD, nothing dispatched');
    await h.kill('api');
    if ((await pending) !== 'broken') throw new Failed('the request was answered');
  } finally {
    await lock.query('ROLLBACK').catch(() => undefined);
    await lock.end();
  }
  await h.startApi();
  await h.startWorker();
  await h.waitFor('both holds are released by the sweepers', 240, async () => {
    const [capacity] = await h.capacityOf(requestId);
    const [hold] = await h.holds(`request_id = '${requestId}'`);
    return capacity.state === 'RELEASED' && hold.status === 'RELEASED';
  });
  const [capacity] = await h.capacityOf(requestId);
  const [hold] = await h.holds(`request_id = '${requestId}'`);
  h.note(
    `customer hold ${hold.status} (${hold.reason}), capacity ${capacity.state} (${capacity.reason})`,
  );
  if ((await dispatches()) !== 0) throw new Failed('the supplier received a request');
  h.note('the supplier received nothing; no operator action was needed');
  const next = await h.chat({ content: 'After the restart.', stream: false, model: MODEL });
  if (next.status !== 200) throw new Failed(`a new request failed: HTTP ${next.status}`);
  await noteUnfinishedRequests(h);
  return checkInvariants(h);
});
