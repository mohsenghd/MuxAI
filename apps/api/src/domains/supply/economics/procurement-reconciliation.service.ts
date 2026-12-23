// Proves that the procurement book is consistent and separate from request-level figures. Zero
// differences is the invariant. The customer ledger has its own check.
import { Injectable } from '@nestjs/common';
import type { SupplyReconciliationDto } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { closedMonthsTotal } from './allocations.service.ts';
import type { Tx } from './database.ts';
import { ExpenseBook } from './expense-book.ts';

export type ProcurementDifference = SupplyReconciliationDto['differences'][number];

@Injectable()
export class ProcurementReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly book: ExpenseBook,
  ) {}

  /** Every figure comes from one snapshot, so it is safe under load. */
  findDifferences(): Promise<ProcurementDifference[]> {
    return this.prisma.client.$transaction(
      async (tx) => {
        // Amounts are recomputed from what was paid, not read back from the column under test.
        const differences = await tx.$queryRaw<ProcurementDifference[]>`
          SELECT 'expense_amount' AS "check", id AS subject,
                 round(original_amount::numeric * COALESCE(rate_to_usd, '1')::numeric * 1000000000)::text AS expected,
                 amount::text AS actual
          FROM supply_expenses
          WHERE amount <> round(original_amount::numeric * COALESCE(rate_to_usd, '1')::numeric * 1000000000)
          UNION ALL
          SELECT 'expense_reversal', r.id, COALESCE((-o.amount)::text, 'original'), r.amount::text
          FROM supply_expenses r LEFT JOIN supply_expenses o ON o.id = r.reversal_of_id
          WHERE r.reversal_of_id IS NOT NULL
            AND (o.id IS NULL OR o.reversal_of_id IS NOT NULL OR r.amount <> -o.amount
                 OR (r.kind, r.account_id, r.term_id, r.agreement_id, r.recognition, r.paid_at,
                     r.service_period_start, r.service_period_end)
                    IS DISTINCT FROM
                    (o.kind, o.account_id, o.term_id, o.agreement_id, o.recognition, o.paid_at,
                     o.service_period_start, o.service_period_end))
          UNION ALL
          SELECT 'expense_reversal', reversal_of_id, '1', COUNT(*)::text
          FROM supply_expenses WHERE reversal_of_id IS NOT NULL
          GROUP BY reversal_of_id HAVING COUNT(*) > 1
          UNION ALL
          SELECT 'idempotency_key', idempotency_key, '1', COUNT(*)::text
          FROM supply_expenses GROUP BY idempotency_key HAVING COUNT(*) > 1
          UNION ALL
          -- A fixed expense belongs to a purchase, never to a customer request.
          SELECT 'expense_request_reference', e.id, 'none', r.request_id
          FROM supply_expenses e
          JOIN reservations r ON r.request_id IN
            (e.reference, e.idempotency_key, regexp_replace(e.idempotency_key, '^expense:', ''))
          WHERE e.kind::text <> 'INCREMENTAL_USAGE'
          UNION ALL
          -- The cost of a request is the sum of its attempts' supplier costs. More than that would
          -- be the analytic figure. Records an operator resolved carry a stated cost instead.
          SELECT 'allocated_cost_as_expense', u.id, COALESCE(SUM(a.supplier_cost), 0)::text,
                 u.known_supplier_cost::text
          FROM usage_records u JOIN usage_attempts a ON a.usage_record_id = u.id
          WHERE u.reconciliation::text = 'NONE'
          GROUP BY u.id
          HAVING BOOL_OR(a.cost_basis::text = 'FIXED_CAPACITY')
             AND (u.known_supplier_cost <> COALESCE(SUM(a.supplier_cost), 0)
                  OR u.supplier_cost IS DISTINCT FROM u.known_supplier_cost)`;

        const terms = await tx.$queryRaw<{ termId: string; landed: string }[]>`
          SELECT term_id AS "termId",
                 COALESCE(SUM(round(original_amount::numeric * COALESCE(rate_to_usd, '1')::numeric * 1000000000))
                   FILTER (WHERE kind::text <> 'INCREMENTAL_USAGE'), 0)::text AS landed
          FROM supply_expenses WHERE term_id IS NOT NULL GROUP BY term_id`;
        const reported = await this.book.landedCosts(
          tx,
          terms.map((term) => term.termId),
        );
        for (const { termId, landed } of terms) {
          const actual = (reported.get(termId) ?? 0n).toString();
          if (actual !== landed) {
            differences.push({
              check: 'term_landed_cost',
              subject: termId,
              expected: landed,
              actual,
            });
          }
        }
        differences.push(...(await closedMonthDifferences(tx)));
        return differences;
      },
      { isolationLevel: 'RepeatableRead', timeout: 60_000 },
    );
  }
}

/** Closed months of an account add up to the cost recognized by the end of the last one. */
async function closedMonthDifferences(tx: Tx): Promise<ProcurementDifference[]> {
  const closed = await tx.supplyRevenueAllocation.groupBy({
    by: ['accountId'],
    _sum: { allocatedCost: true },
    _max: { periodEnd: true, createdAt: true },
  });
  const entries = await tx.supplyExpense.findMany({
    where: { accountId: { in: closed.map((row) => row.accountId) } },
  });
  return closed.flatMap(({ accountId, _sum, _max }) => {
    const { periodEnd, createdAt } = _max;
    if (!periodEnd || !createdAt) return [];
    const expected = closedMonthsTotal(
      entries.filter((entry) => entry.accountId === accountId),
      { periodEnd, createdAt },
    );
    const actual = _sum.allocatedCost ?? 0n;
    if (actual === expected) return [];
    return [
      {
        check: 'period_allocation' as const,
        subject: accountId,
        expected: expected.toString(),
        actual: actual.toString(),
      },
    ];
  });
}
