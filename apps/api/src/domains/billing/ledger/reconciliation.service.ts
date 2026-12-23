// Proves that every derived figure still equals the ledger. Zero differences is the invariant.
import { Injectable } from '@nestjs/common';
import type { NanoUsd } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';

export type ReconciliationCheck =
  | 'wallet_available'
  | 'wallet_reserved'
  | 'open_reservations'
  | 'credit_lots'
  | 'payment_credit'
  | 'usage_revenue'
  | 'budget_reserved'
  | 'allowance_reserved'
  | 'allowance_consumed'
  | 'empty_transaction';

export interface ReconciliationDifference {
  check: ReconciliationCheck;
  /** Workspace, payment, budget, meter or transaction the difference belongs to. */
  subject: string;
  /** Figure derived from the ledger or the reservations (nano-USD). */
  expected: NanoUsd;
  /** Stored counter or cache (nano-USD). */
  actual: NanoUsd;
}

interface Row {
  check: ReconciliationCheck;
  subject: string;
  expected: string;
  actual: string;
}

@Injectable()
export class ReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  /** One statement, so every figure comes from the same snapshot and it is safe under load. */
  async findDifferences(): Promise<ReconciliationDifference[]> {
    const rows = await this.prisma.client.$queryRaw<Row[]>`
      WITH movements AS (
        SELECT to_account_id AS account_id, amount FROM ledger_legs
        UNION ALL
        SELECT from_account_id, -amount FROM ledger_legs
      ),
      wallet_ledger AS (
        SELECT a.workspace_id,
               COALESCE(SUM(m.amount) FILTER (WHERE a.kind::text = 'WALLET_AVAILABLE'), 0) AS available,
               COALESCE(SUM(m.amount) FILTER (WHERE a.kind::text = 'WALLET_RESERVED'), 0) AS reserved
        FROM ledger_accounts a
        LEFT JOIN movements m ON m.account_id = a.id
        WHERE a.workspace_id IS NOT NULL
        GROUP BY a.workspace_id
      ),
      open_holds AS (
        SELECT workspace_id, SUM(amount) AS held
        FROM reservations
        WHERE funding::text = 'WALLET' AND status::text IN ('HELD', 'RECONCILE')
        GROUP BY workspace_id
      ),
      lots AS (
        SELECT workspace_id, SUM(remaining) AS remaining FROM credit_lots GROUP BY workspace_id
      ),
      wallets AS (
        SELECT COALESCE(l.workspace_id, w.workspace_id) AS workspace_id,
               COALESCE(l.available, 0) AS ledger_available,
               COALESCE(l.reserved, 0) AS ledger_reserved,
               COALESCE(w.available, 0) AS cached_available,
               COALESCE(w.reserved, 0) AS cached_reserved
        FROM wallet_ledger l
        FULL OUTER JOIN wallet_balances w ON w.workspace_id = l.workspace_id
      ),
      revenue AS (
        SELECT t.workspace_id, SUM(g.amount) AS amount
        FROM ledger_legs g
        JOIN ledger_transactions t ON t.id = g.transaction_id
        WHERE g.to_account_id = 'platform:REVENUE_USAGE' AND t.type::text = 'SETTLE'
        GROUP BY t.workspace_id
      ),
      usage AS (
        SELECT workspace_id, SUM(charged + written_off) AS amount
        FROM usage_records WHERE funding::text = 'WALLET' GROUP BY workspace_id
      ),
      credits AS (
        SELECT p.id, p.credit_amount,
               COALESCE((SELECT SUM(g.amount) FROM ledger_transactions t
                         JOIN ledger_legs g ON g.transaction_id = t.id
                         WHERE t.idempotency_key = 'payment:' || p.id
                           AND g.to_account_id = CASE WHEN p.purpose::text = 'TOPUP'
                             THEN 'wallet:' || p.workspace_id || ':available'
                             ELSE 'platform:SUBSCRIPTION_DEFERRED' END), 0) AS posted,
               p.status::text AS status
        FROM payments p
      ),
      budget_holds AS (
        SELECT b.id, b.reserved,
               COALESCE((SELECT SUM(r.amount) FROM reservations r
                         WHERE r.workspace_id = b.workspace_id
                           AND r.status::text IN ('HELD', 'RECONCILE')
                           AND b.id = ANY(r.budget_ids)), 0) AS held
        FROM budgets b
      ),
      meter_use AS (
        SELECT m.id, m.reserved, m.consumed,
               COALESCE(SUM(r.amount) FILTER (WHERE r.status::text IN ('HELD', 'RECONCILE')), 0) AS held,
               COALESCE(SUM(u.charged), 0) AS charged
        FROM allowance_meters m
        LEFT JOIN reservations r ON r.allowance_meter_id = m.id
        LEFT JOIN usage_records u ON u.reservation_id = r.id
        GROUP BY m.id
      )
      SELECT 'wallet_available' AS "check", workspace_id AS subject,
             ledger_available::text AS expected, cached_available::text AS actual
      FROM wallets WHERE ledger_available <> cached_available
      UNION ALL
      SELECT 'wallet_reserved', workspace_id, ledger_reserved::text, cached_reserved::text
      FROM wallets WHERE ledger_reserved <> cached_reserved
      UNION ALL
      SELECT 'open_reservations', COALESCE(w.workspace_id, h.workspace_id),
             COALESCE(w.ledger_reserved, 0)::text, COALESCE(h.held, 0)::text
      FROM wallets w FULL OUTER JOIN open_holds h ON h.workspace_id = w.workspace_id
      WHERE COALESCE(w.ledger_reserved, 0) <> COALESCE(h.held, 0)
      UNION ALL
      SELECT 'credit_lots', COALESCE(w.workspace_id, l.workspace_id),
             COALESCE(w.ledger_available + w.ledger_reserved, 0)::text, COALESCE(l.remaining, 0)::text
      FROM wallets w FULL OUTER JOIN lots l ON l.workspace_id = w.workspace_id
      WHERE COALESCE(w.ledger_available + w.ledger_reserved, 0) <> COALESCE(l.remaining, 0)
      UNION ALL
      SELECT 'payment_credit', id, posted::text,
             CASE WHEN status = 'APPROVED' THEN credit_amount ELSE 0 END::text
      FROM credits WHERE posted <> CASE WHEN status = 'APPROVED' THEN credit_amount ELSE 0 END
      UNION ALL
      SELECT 'usage_revenue', COALESCE(r.workspace_id, u.workspace_id),
             COALESCE(r.amount, 0)::text, COALESCE(u.amount, 0)::text
      FROM revenue r FULL OUTER JOIN usage u ON u.workspace_id = r.workspace_id
      WHERE COALESCE(r.amount, 0) <> COALESCE(u.amount, 0)
      UNION ALL
      SELECT 'budget_reserved', id, held::text, reserved::text FROM budget_holds WHERE held <> reserved
      UNION ALL
      SELECT 'allowance_reserved', id, held::text, reserved::text FROM meter_use WHERE held <> reserved
      UNION ALL
      SELECT 'allowance_consumed', id, charged::text, consumed::text FROM meter_use WHERE charged <> consumed
      UNION ALL
      SELECT 'empty_transaction', t.id, '1', '0'
      FROM ledger_transactions t
      WHERE NOT EXISTS (SELECT 1 FROM ledger_legs g WHERE g.transaction_id = t.id)`;
    return rows.map((row) => ({
      check: row.check,
      subject: row.subject,
      expected: BigInt(row.expected),
      actual: BigInt(row.actual),
    }));
  }
}
