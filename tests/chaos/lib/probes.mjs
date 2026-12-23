// Invariant probes: what must be true after any disturbance. Add one by appending to PROBES; a
// probe returns { status: 'PASS' | 'FAIL' | 'SKIP', detail }. A SKIP is never counted as a pass.
import path from 'node:path';
import { Failed } from './harness.mjs';

/** Sweepers run once a minute; a hold may be that much past its expiry. */
const SWEEP_GRACE_SECONDS = 70;

const pass = (detail) => ({ status: 'PASS', detail });
const fail = (detail) => ({ status: 'FAIL', detail });
const skip = (detail) => ({ status: 'SKIP', detail });

export const PROBES = [
  {
    id: 'customer holds past expiry',
    async run(h) {
      const rows = await h.holds(
        `status = 'HELD' AND expires_at < now() - interval '${SWEEP_GRACE_SECONDS} seconds'`,
      );
      return rows.length === 0 ? pass('none still HELD') : fail(`${rows.length} still HELD`);
    },
  },
  {
    id: 'wallet reserved',
    async run(h) {
      const reserved = await h.walletReserved();
      return reserved === '0' ? pass('0 nUSD') : fail(`${reserved} nUSD still reserved`);
    },
  },
  {
    id: 'ledger reconciliation',
    async run(h) {
      const result = h.run('reconcile', [path.join(h.dist, 'reconcile.js'), 'ledger'], h.apiDir);
      const last = result.output.split('\n').at(-1);
      return result.status === 0 ? pass(last) : fail(last);
    },
  },
  {
    id: 'capacity holds past expiry',
    async run(h) {
      const [table] = await h.query(`SELECT to_regclass('supply_capacity_reservations') AS t`);
      if (!table.t) return skip('no supply capacity tables in this database');
      const grace = Number(h.env.SUPPLY_SWEEP_INTERVAL_SECONDS ?? 60) + 10;
      const [row] = await h.query(
        `SELECT count(*) FILTER (WHERE state = 'HELD')::int AS held,
                count(*) FILTER (WHERE state = 'HELD'
                                 AND expires_at < now() - $1 * interval '1 second')::int AS late,
                count(*)::int AS total
           FROM supply_capacity_reservations`,
        [grace],
      );
      const detail = `${row.total} reservations, ${row.held} HELD, ${row.late} past expiry`;
      return row.late === 0 ? pass(detail) : fail(detail);
    },
  },
  {
    id: 'capacity reservations open',
    async run(h) {
      const [table] = await h.query(`SELECT to_regclass('supply_capacity_reservations') AS t`);
      if (!table.t) return skip('no supply capacity tables in this database');
      const [row] = await h.query(
        `SELECT count(*) FILTER (WHERE state = 'HELD')::int AS held,
                count(*) FILTER (WHERE state = 'RECONCILE')::int AS reconcile
           FROM supply_capacity_reservations`,
      );
      const detail = `${row.held} HELD, ${row.reconcile} RECONCILE`;
      return row.held + row.reconcile === 0 ? pass(detail) : fail(detail);
    },
  },
  {
    // The same command verify.ps1 runs: every check must report no difference.
    id: 'reconcile ledger procurement capacity inventory',
    async run(h) {
      const names = ['ledger', 'procurement', 'capacity', 'inventory'];
      const result = h.run(
        'reconcile-all',
        [path.join(h.dist, 'reconcile.js'), ...names],
        h.apiDir,
      );
      const lines = result.output
        .split(/\r?\n/)
        .filter((line) => /^reconcile: \w+: (\d+ difference|could not run)/.test(line));
      const clean = names.every((n) => lines.includes(`reconcile: ${n}: 0 difference(s)`));
      const detail = lines.map((line) => line.replace('reconcile: ', '')).join('; ');
      return result.status === 0 && clean ? pass(detail) : fail(detail || 'no summary lines');
    },
  },
  {
    // VEGA: SupplyCapacityPort.invariants() through the operator API.
    id: 'capacity invariants',
    async run(h) {
      const call = await h.operator();
      const res = await call('GET', '/api/admin/supply/capacity/invariants');
      if (res.status === 404) return skip('the operator API has no capacity invariants route');
      if (res.status !== 200) return fail(`HTTP ${res.status}`);
      const differences = res.body.data;
      if (!Array.isArray(differences)) return fail('unexpected response shape');
      return differences.length === 0
        ? pass('no differences')
        : fail(JSON.stringify(differences.slice(0, 5)));
    },
  },
  {
    id: 'procurement reconciliation',
    async run(h) {
      const args = [path.join(h.dist, 'reconcile.js'), 'procurement'];
      const result = h.run('reconcile-procurement', args, h.apiDir);
      const last = result.output.split('\n').at(-1);
      return result.status === 0 ? pass(last) : fail(last);
    },
  },
];

/** Runs every probe, records each line, and fails if any probe fails. */
export async function checkInvariants(h, { only } = {}) {
  const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
  for (const probe of PROBES) {
    if (only && !only.includes(probe.id)) continue;
    let result;
    try {
      result = await probe.run(h);
    } catch (error) {
      result = fail(`probe could not run: ${error.message}`);
    }
    counts[result.status] += 1;
    h.note(`[${result.status}] ${probe.id}: ${result.detail}`);
  }
  const summary = `probes ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped`;
  if (counts.FAIL > 0) throw new Failed(summary);
  return summary;
}

/** Observation only: a killed request stays in the request log as it was. */
export async function noteUnfinishedRequests(h) {
  const rows = await h.query(
    `SELECT status::text AS status, settlement::text AS settlement, count(*)::int AS n
       FROM gateway_requests WHERE status NOT IN ('COMPLETED','PARTIAL','FAILED')
      GROUP BY 1, 2`,
  );
  h.note(`observation: unfinished request-log rows: ${JSON.stringify(rows)}`);
}
