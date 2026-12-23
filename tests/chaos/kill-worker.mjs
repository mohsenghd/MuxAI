// Scenario (b): kill the worker, make work fall due while it is down (a document to ingest, an
// expired customer hold), restart it and check that the jobs catch up.
//   node tests/chaos/kill-worker.mjs [--name chaos] [--api-port 4148] [--push]
import { HOLD_TTL_SECONDS, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

const EVERY_MINUTE = [
  'billing.sweep-reservations',
  'billing.deliver-alerts',
  'gateway.provider-health',
  'gateway.confirm-settlements',
];

await scenario('kill-worker', {}, async (h) => {
  await h.prepare();
  await h.startApi();
  await h.startWorker();
  await h.setHoldTtl();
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
  const hold = await h.killApiMidStream();
  await h.startApi();
  await sleep((HOLD_TTL_SECONDS + 15) * 1000);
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
  await h.waitFor('every one-minute job has run again', 150, async () => {
    return (await completed(restarted)).length === EVERY_MINUTE.length;
  });
  h.note(`completed again after the restart: ${EVERY_MINUTE.join(', ')}`);
  await h.resolveParkedHolds();
  await noteUnfinishedRequests(h);
  return checkInvariants(h);
});
