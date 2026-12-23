// The API is killed during a streamed answer of a request that carried an `Idempotency-Key`, and
// the client repeats that key: before the worker closes the stranded request, after it, and after
// an operator has released the customer's hold. There must never be a second dispatch or a charge.
//   node tests/chaos/kill-api-idempotency.mjs [--name chaos] [--api-port 4148] [--push]
// The request goes to the SYNTHETIC supplier (a local fixture, not a real provider), whose own
// counter proves how many requests reached it. `gateway.close-interrupted` waits
// attempts x longest route timeout + 10 minutes; the route timeouts of this private database are
// shortened, the 10 minutes are fixed in the code, so the run waits about 11 minutes.
import { IDEMPOTENCY_HEADERS } from '../../packages/contracts/src/http/gateway.ts';
import { DEFAULT_RETRY_POLICY } from '../../packages/gateway/src/router.ts';
import { Failed, scenario, sleep } from './lib/harness.mjs';
import { checkInvariants, noteUnfinishedRequests } from './lib/probes.mjs';

const MODEL = 'synthetic-chat-small';
const ROUTE_TIMEOUT_MS = 10_000;
/** `MARGIN_MS` of the close-interrupted job. */
const MARGIN_MS = 10 * 60_000;
const DEADLINE_MS = DEFAULT_RETRY_POLICY.maxAttempts * ROUTE_TIMEOUT_MS + MARGIN_MS;

await scenario('kill-api-idempotency', {}, async (h) => {
  await h.prepare({ supply: true });
  await h.startApi();
  await h.setHoldTtl();
  await h.query('UPDATE provider_routes SET total_timeout_ms = $1', [ROUTE_TIMEOUT_MS]);
  h.note(
    `every route timeout set to ${ROUTE_TIMEOUT_MS} ms in this private database: ` +
      `close-interrupted deadline ${DEADLINE_MS / 1000} s`,
  );
  const wallets = () =>
    h
      .query('SELECT row_to_json(w)::text AS row FROM wallet_balances w ORDER BY 1')
      // Time stamps and row versions change with every posting; the amounts must not.
      .then((rows) =>
        rows
          .map(({ row }) => JSON.parse(row))
          .map((w) =>
            JSON.stringify(w, (k, v) => (k === 'updated_at' || k === 'version' ? undefined : v)),
          )
          .sort()
          .join('\n'),
      );
  const before = await wallets();
  const records = async () =>
    (await h.query('SELECT count(*)::int AS n FROM gateway_requests'))[0].n;
  const recordsBefore = await records();
  const dispatches = async () =>
    (await h.supplier.state()).accounts.reduce((sum, a) => sum + a.accepted, 0);
  if ((await dispatches()) !== 0) throw new Failed('the supplier had requests before the test');

  await h.supplier.faults({ chunkDelayMs: 300 });
  const headers = { 'idempotency-key': `chaos-${crypto.randomUUID()}` };
  const sent = Date.now();
  const hold = await h.killApiMidStream({ model: MODEL, headers });
  await h.supplier.faults({});
  await h.startApi();

  const repeat = async (label, expectedCode, override = {}) => {
    const response = await h.chat({ ...h.midStreamRequest, ...override });
    const text = await response.text();
    const code = /"code"\s*:\s*"([a-z0-9_]+)"/.exec(text)?.[1];
    const status = response.headers.get(IDEMPOTENCY_HEADERS.status);
    const charge = response.headers.get(IDEMPOTENCY_HEADERS.chargeNanoUsd);
    const count = await dispatches();
    h.note(
      `repeat ${label}: HTTP ${response.status} ${code}` +
        `${status ? `, original ${status}` : ''}${charge === null ? '' : `, charged ${charge}`}; ` +
        `supplier dispatches ${count}`,
    );
    if (code !== expectedCode) throw new Failed(`${label}: expected ${expectedCode}, got ${code}`);
    if (count !== 1) throw new Failed(`${label}: ${count} dispatches instead of 1`);
    return { status, charge };
  };

  await repeat('after the restart', 'idempotency_request_in_progress');
  await h.startWorker();
  await h.waitFor('the sweeper parks the customer hold', 180, async () => {
    const rows = await h.holds(`id = '${hold.id}' AND status = 'RECONCILE'`);
    return rows.length > 0;
  });
  await repeat('with the hold parked, before the deadline', 'idempotency_request_in_progress');
  const requestRow = async () =>
    (
      await h.query(
        'SELECT status::text AS status, settlement::text AS settlement FROM gateway_requests WHERE id = $1',
        [hold.requestId],
      )
    )[0];
  if ((await requestRow()).status !== 'PENDING') throw new Failed('the request was closed early');

  h.note('waiting for gateway.close-interrupted');
  const limit = Date.now() + DEADLINE_MS + 180_000;
  let closed = await requestRow();
  while (closed.status === 'PENDING') {
    if (Date.now() > limit) throw new Failed('the request was not closed after its deadline');
    await sleep(5_000);
    closed = await requestRow();
  }
  const waited = Math.round((Date.now() - sent) / 1000);
  h.note(
    `request closed as ${closed.status}, settlement ${closed.settlement}, ${waited} s after it was sent`,
  );
  if (closed.status !== 'INTERRUPTED' || closed.settlement !== 'UNKNOWN') {
    throw new Failed('expected INTERRUPTED / UNKNOWN for a dispatched request');
  }
  if (waited * 1000 < DEADLINE_MS) throw new Failed('closed before the deadline');
  const after = await repeat('after the deadline', 'idempotency_request_completed');
  if (after.status !== 'interrupted') throw new Failed(`original status ${after.status}`);
  // The hold is still parked, so no charge is stated: an absent header never means free.
  if (after.charge !== null) throw new Failed(`a charge was stated: ${after.charge}`);

  if ((await h.resolveParkedHolds()) !== 1) throw new Failed('expected one parked hold');
  const released = await repeat(
    'after the operator released the hold',
    'idempotency_request_completed',
  );
  if (released.charge !== '0') throw new Failed(`expected a charge of 0, got ${released.charge}`);
  await repeat('with another body', 'idempotency_key_reused', { maxTokens: 10 });

  const added = (await records()) - recordsBefore;
  if (added !== 1) throw new Failed(`expected 1 new request record, found ${added}`);
  if ((await wallets()) !== before)
    throw new Failed('wallet amounts differ from before the request');
  h.note('1 request record, wallet amounts as before the request: nothing was charged');
  await noteUnfinishedRequests(h);
  return checkInvariants(h);
});
