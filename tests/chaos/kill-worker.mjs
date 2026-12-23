// Scenario (b): kill the worker, make work fall due while it is down (a document to ingest, an
// expired customer hold), restart it and check that the jobs catch up.
//   node tests/chaos/kill-worker.mjs [--supply] [--name chaos] [--api-port 4148] [--push]
// With --supply the expired request goes to the SYNTHETIC supplier (a local fixture), and its
// capacity reservation falls due while the worker is down, too.
import { HOLD_TTL_SECONDS, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

const EVERY_MINUTE = [
  'billing.sweep-reservations',
  'billing.deliver-alerts',
  'gateway.provider-health',
  'gateway.confirm-settlements',
];

const SUPPLY_MODEL = 'synthetic-chat-small';
const ROUTE_TIMEOUT_MS = 30_000;

await scenario('kill-worker', { supply: { type: 'boolean', default: false } }, async (h) => {
  const { supply } = h.options;
  await h.prepare({ supply });
  await h.startApi();
  await h.startWorker();
  await h.setHoldTtl();
  if (supply) {
    await h.setSyntheticRouteTimeout(ROUTE_TIMEOUT_MS);
    await h.supplier.faults({ chunkDelayMs: 300 });
  }
  const completed = (since) =>
    h
      .query(
        `SELECT DISTINCT name FROM pgboss.job
          WHERE state = 'completed' AND completed_on > $1 AND name = ANY($2)`,
        [since, EVERY_MINUTE],
      )
      .then((rows) => rows.map((r) => r.name));
  await h.waitFor('the scheduled jobs run once', 90, async () => {
    return (await completed(new Date(0))).length === EVERY_MINUTE.length;
  });
  await h.kill('worker');

  // The knowledge base needs a subscription seat; the seed gives one to this member.
  const member = await h.signIn('member@funded.demo.muxai.test');
  const form = new FormData();
  form.append('file', new Blob([`Chaos document ${Date.now()}.\n`.repeat(20)]), 'chaos.txt');
  const upload = await member('POST', '/api/studio/documents', undefined, form);
  if (upload.status >= 300) throw new Error(`upload failed: HTTP ${upload.status}`);
  const documentStatus = async () => {
    const list = await member('GET', '/api/studio/documents');
    return list.body.data.find((d) => d.id === upload.body.data.id)?.status;
  };
  const hold = await h.killApiMidStream({ model: supply ? SUPPLY_MODEL : undefined });
  if (supply) await h.supplier.faults({});
  await h.startApi();
  // With supply: past the capacity reservation's expiry (route timeout plus a minute) as well.
  await sleep((supply ? ROUTE_TIMEOUT_MS / 1000 + 75 : HOLD_TTL_SECONDS + 15) * 1000);
  if (supply) {
    const [capacity] = await h.capacityOf(hold.requestId);
    h.note(`worker down: capacity reservation ${capacity.state} (expired)`);
    if (capacity.state !== 'HELD') throw new Error('capacity was swept although no worker runs');
  }
  const [waiting] = await h.holds(`id = '${hold.id}'`);
  const before = await documentStatus();
  h.note(`worker down, work due: hold ${waiting.status} (expired), document ${before}`);
  if (waiting.status !== 'HELD' || before === 'READY') {
    throw new Error('work was done although no worker runs');
  }

  const [{ now: restarted }] = await h.query('SELECT now() AS now');
  await h.startWorker();
  await h.waitFor('the document is ingested', 90, async () => (await documentStatus()) === 'READY');
  h.note('document ingested after the restart');
  await h.waitFor('the expired hold is swept', 150, async () => {
    return (await h.holds(`id = '${hold.id}' AND status = 'RECONCILE'`)).length === 1;
  });
  h.note('expired hold parked (RECONCILE) after the restart');
  if (supply) {
    await h.waitFor('the capacity hold is swept', 90, async () => {
      return (await h.capacityOf(hold.requestId))[0].state === 'RECONCILE';
    });
    h.note('expired capacity reservation in RECONCILE after the restart');
  }
  await h.waitFor('every one-minute job has run again', 150, async () => {
    return (await completed(restarted)).length === EVERY_MINUTE.length;
  });
  h.note(`completed again after the restart: ${EVERY_MINUTE.join(', ')}`);
  await h.resolveParkedHolds();
  await noteUnfinishedRequests(h);
  return checkInvariants(h);
});
