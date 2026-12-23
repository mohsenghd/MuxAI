// Follows the money of one supply account through the stored rows, with SQL of its own, so that the
// figures of the API can be checked against something that does not share its code. Reads only.
//   DATABASE_URL=... node apps/api/test/supply/economics/worked-example.queries.ts [options]
//     --account <ID or name>   default: the account that was bought last
//     --as-of <ISO date>       default: now
//     --sql                    print the queries with their values instead of running them
// Money is nano-USD in the tables; every `usd` column below is the exact decimal of it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** $1 = account ID, $2 = as of. A period begins inclusive and ends exclusive; months are UTC. */
export const QUERIES = {
  '1 purchase: every entry of the procurement book': `
SELECT kind::text, original_amount, currency, rate_to_usd, round(amount / 1e9, 9)::text AS usd,
       recognition::text, paid_at, service_period_start, service_period_end
FROM supply_expenses WHERE account_id = $1 AND created_at <= $2
ORDER BY created_at, id`,

  '2 landed cost: purchase, tax, verification and fees, less refunds and credits': `
SELECT term_id,
       round(COALESCE(SUM(amount) FILTER (WHERE kind::text IN ('PURCHASE', 'RENEWAL')), 0) / 1e9, 9)::text
         AS purchase_usd,
       round(SUM(amount) / 1e9, 9)::text AS landed_usd
FROM supply_expenses
WHERE account_id = $1 AND created_at <= $2 AND kind::text <> 'INCREMENTAL_USAGE'
GROUP BY term_id ORDER BY MIN(created_at)`,

  '3 recognized expense: total x complete days / days of the period, rounded down once': `
SELECT service_period_start, total_days, elapsed_days,
       round(total / 1e9, 9)::text AS total_usd,
       round(div(total * elapsed_days, total_days) / 1e9, 9)::text AS recognized_usd
FROM (
  SELECT service_period_start, SUM(amount) AS total, days AS total_days,
         LEAST(days, GREATEST(0, floor(extract(epoch FROM $2::timestamptz - service_period_start) / 86400)))
           AS elapsed_days
  FROM (SELECT *, ceil(extract(epoch FROM service_period_end - service_period_start) / 86400) AS days
        FROM supply_expenses
        WHERE account_id = $1 AND kind::text <> 'INCREMENTAL_USAGE' AND recognition::text = 'STRAIGHT_LINE'
          AND created_at <= $2) entry
  GROUP BY service_period_start, service_period_end, days
) period
UNION ALL
SELECT NULL, NULL, NULL, round(SUM(amount) / 1e9, 9)::text, round(SUM(amount) / 1e9, 9)::text
FROM supply_expenses
WHERE account_id = $1 AND kind::text <> 'INCREMENTAL_USAGE' AND recognition::text = 'IMMEDIATE'
  AND paid_at <= $2 AND created_at <= $2
HAVING COUNT(*) > 0
ORDER BY 1`,

  '4 planning rate: landed cost / (allowance x target), per 1M units, rounded up once': `
SELECT COALESCE(model_id, '(every other model)') AS model, overridden AS stated_by_operator,
       round(landed_cost / 1e9, 9)::text AS landed_usd, allowance::text, allowance_unit,
       target_utilization_bps,
       round(ceil(landed_cost * 1000000::numeric * 10000 / (allowance * target_utilization_bps)) / 1e9, 9)::text
         AS derived_usd_per_1m,
       round(output / 1e9, 9)::text AS stored_usd_per_1m, round(fee_output / 1e9, 9)::text AS fee_usd_per_1m
FROM supply_cost_rates
WHERE version_id = (SELECT version_id FROM supply_cost_rates WHERE account_id = $1 AND valid_from <= $2
                    ORDER BY valid_from DESC, sequence DESC LIMIT 1)
ORDER BY sequence`,

  '5 requests: customer charge, expense of the request, planning figure, contribution': `
SELECT u.created_at, u.request_id, u.model_id, u.workspace_id,
       (u.input_tokens + u.cached_input_tokens + u.cache_write_tokens + u.output_tokens)::text AS tokens,
       round((u.charged - u.refunded) / 1e9, 9)::text AS charge_usd,
       round((u.charged_paid - u.refunded_paid) / 1e9, 9)::text AS paid_usd,
       round(u.supplier_cost / 1e9, 9)::text AS supplier_cost_usd,
       round((SELECT SUM(a.allocated_cost) FROM usage_attempts a
              WHERE a.usage_record_id = u.id AND a.supply_account_id = $1) / 1e9, 9)::text AS allocated_usd,
       round((u.charged_paid - u.refunded_paid - u.supplier_cost) / 1e9, 9)::text AS contribution_usd
FROM usage_records u
WHERE u.created_at <= $2
  AND EXISTS (SELECT 1 FROM usage_attempts a WHERE a.usage_record_id = u.id AND a.supply_account_id = $1)
ORDER BY u.created_at, u.id`,

  '6 ledger: the legs behind these charges (one amount from one account to another)': `
SELECT t.related_request_id AS request_id, t.type::text, f.kind::text AS from_account, o.kind::text AS to_account,
       round(SUM(l.amount) / 1e9, 9)::text AS usd
FROM ledger_transactions t
JOIN ledger_legs l ON l.transaction_id = t.id
JOIN ledger_accounts f ON f.id = l.from_account_id
JOIN ledger_accounts o ON o.id = l.to_account_id
WHERE t.created_at <= $2 AND t.related_request_id IN (
  SELECT u.request_id FROM usage_records u JOIN usage_attempts a ON a.usage_record_id = u.id
  WHERE a.supply_account_id = $1)
GROUP BY 1, 2, 3, 4 ORDER BY MIN(t.created_at), 1, 2, 3, 4`,

  '7 month close: what usage carries and what nobody used; TOTAL is what was recognized': `
WITH rows AS (
  SELECT to_char(period_start AT TIME ZONE 'UTC', 'YYYY-MM') AS month, line::text AS line, model_id,
         workspace_id, unit, consumed_units, allocated_cost, attributed_revenue
  FROM supply_revenue_allocations WHERE account_id = $1 AND created_at <= $2
)
SELECT * FROM (
SELECT month, line, model_id, workspace_id, unit, consumed_units::text,
       round(allocated_cost / 1e9, 9)::text AS cost_usd, round(attributed_revenue / 1e9, 9)::text AS revenue_usd
FROM rows
UNION ALL
SELECT month, 'TOTAL', NULL, NULL, NULL, SUM(consumed_units)::text,
       round(SUM(allocated_cost) / 1e9, 9)::text, round(SUM(attributed_revenue) / 1e9, 9)::text
FROM rows GROUP BY month
) shown
ORDER BY month, array_position(ARRAY['USED', 'UNUSED', 'TOTAL'], line), model_id, workspace_id`,

  '8 result: paid revenue - recognized fixed cost - usage fees': `
WITH period AS (
  SELECT SUM(amount) AS total, service_period_start AS starts,
         ceil(extract(epoch FROM service_period_end - service_period_start) / 86400) AS days
  FROM supply_expenses
  WHERE account_id = $1 AND kind::text <> 'INCREMENTAL_USAGE' AND recognition::text = 'STRAIGHT_LINE'
    AND created_at <= $2
  GROUP BY service_period_start, service_period_end
), figure AS (
  SELECT
    (SELECT COALESCE(SUM(div(total * LEAST(days, GREATEST(0,
        floor(extract(epoch FROM $2::timestamptz - starts) / 86400))), days)), 0) FROM period)
    + (SELECT COALESCE(SUM(amount), 0) FROM supply_expenses
       WHERE account_id = $1 AND kind::text <> 'INCREMENTAL_USAGE' AND recognition::text = 'IMMEDIATE'
         AND paid_at <= $2 AND created_at <= $2) AS recognized,
    (SELECT COALESCE(SUM(u.charged_paid - u.refunded_paid), 0) FROM usage_records u
     WHERE u.created_at <= $2 AND $1 = (SELECT a.supply_account_id FROM usage_attempts a
       WHERE a.usage_record_id = u.id ORDER BY (a.result = 'success') DESC, a.position DESC LIMIT 1)) AS revenue,
    (SELECT COALESCE(SUM(a.supplier_cost), 0) FROM usage_attempts a JOIN usage_records u ON u.id = a.usage_record_id
     WHERE a.supply_account_id = $1 AND u.created_at <= $2) AS fees
)
SELECT round(revenue / 1e9, 9)::text AS revenue_usd, round(recognized / 1e9, 9)::text AS recognized_usd,
       round(fees / 1e9, 9)::text AS fees_usd, round((revenue - recognized - fees) / 1e9, 9)::text AS profit_usd,
       CASE WHEN revenue > 0 THEN floor((revenue - recognized - fees) * 10000 / revenue + 0.5)::int END
         AS margin_bps
FROM figure`,
} as const;

export type Title = keyof typeof QUERIES;
export type Rows = Record<string, unknown>[];

export async function trace(
  db: pg.Client,
  accountId: string,
  asOf: Date,
): Promise<Record<Title, Rows>> {
  const found: Partial<Record<Title, Rows>> = {};
  for (const [title, sql] of Object.entries(QUERIES)) {
    found[title as Title] = (await db.query<Record<string, unknown>>(sql, [accountId, asOf])).rows;
  }
  return found as Record<Title, Rows>;
}

async function main(args: string[]): Promise<void> {
  const option = (name: string) => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  const db = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    options: '-c default_transaction_read_only=on -c timezone=UTC',
  });
  await db.connect();
  try {
    const wanted = option('--account') ?? null;
    const { rows } = await db.query<{ id: string; name: string | null }>(
      `SELECT e.account_id AS id, MAX(a.display_name) AS name
       FROM supply_expenses e LEFT JOIN supply_accounts a ON a.id = e.account_id
       WHERE e.account_id IS NOT NULL AND ($1::text IS NULL OR $1 IN (e.account_id, a.display_name))
       GROUP BY 1 ORDER BY MAX(e.created_at) DESC, 1 LIMIT 1`,
      [wanted],
    );
    const [account] = rows;
    if (!account) throw new Error('no such supply account with an entry in the procurement book');
    const asOf = new Date(option('--as-of') ?? Date.now());
    const write = (text: string) => process.stdout.write(`${text}\n`);
    if (args.includes('--sql')) {
      const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
      for (const [title, sql] of Object.entries(QUERIES)) {
        const filled = sql
          .replaceAll('$1', literal(account.id))
          .replaceAll('$2', literal(asOf.toISOString()));
        write(`-- ${title}${filled};\n`);
      }
      return;
    }
    write(`account ${account.id} ${account.name ?? ''}, as of ${asOf.toISOString()}`);
    for (const [title, found] of Object.entries(await trace(db, account.id, asOf))) {
      write(`\n${title}`);
      if (found.length === 0) write('  (no rows)');
      for (const row of found) {
        const cells = Object.entries(row).map(([key, value]) => {
          const text = value instanceof Date ? value.toISOString() : String(value ?? '-');
          return `${key}=${text}`;
        });
        write(`  ${cells.join('  ')}`);
      }
    }
  } finally {
    await db.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
