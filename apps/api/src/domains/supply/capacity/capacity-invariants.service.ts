// S05 §8 as one query per invariant, read from one snapshot of the database. No rows = correct.
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK } from '@muxai/contracts';
import type { CapacityInvariantDifference, Clock } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { ENV } from '../../../common/tokens.ts';

type Row = Omit<CapacityInvariantDifference, 'invariant'>;

@Injectable()
export class CapacityInvariantsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  check(): Promise<CapacityInvariantDifference[]> {
    const overdue = new Date(
      this.clock.now().getTime() - this.env.SUPPLY_SWEEP_INTERVAL_SECONDS * 1_000,
    );
    return this.prisma.client.$transaction(
      async (tx) => {
        const heldAmounts = await tx.$queryRaw<Row[]>`
          SELECT 'window ' || w.id AS subject, COALESCE(h.held, 0)::text AS expected,
                 w.reserved::text AS actual
            FROM supply_quota_windows w
            LEFT JOIN (SELECT h.window_id, SUM(h.amount) AS held
                         FROM supply_capacity_reservation_holds h
                         JOIN supply_capacity_reservations r ON r.id = h.reservation_id
                        WHERE r.state = 'HELD' GROUP BY h.window_id) h ON h.window_id = w.id
           WHERE w.reserved <> COALESCE(h.held, 0)`;
        const inFlight = await tx.$queryRaw<Row[]>`
          WITH held AS (
            SELECT scope, scope_id, COUNT(*) AS n FROM (
              SELECT 'ACCOUNT'::supply_quota_scope AS scope, account_id AS scope_id
                FROM supply_capacity_reservations WHERE state = 'HELD'
              UNION ALL
              SELECT 'QUOTA_GROUP'::supply_quota_scope, unnest(quota_group_ids)
                FROM supply_capacity_reservations WHERE state = 'HELD') s
             GROUP BY scope, scope_id)
          SELECT COALESCE(s.scope, h.scope)::text || ' ' || COALESCE(s.scope_id, h.scope_id) AS subject,
                 COALESCE(h.n, 0)::text AS expected, COALESCE(s.in_flight, 0)::text AS actual
            FROM supply_capacity_scope_states s
            FULL JOIN held h ON h.scope = s.scope AND h.scope_id = s.scope_id
           WHERE COALESCE(h.n, 0) <> COALESCE(s.in_flight, 0)`;
        const negative = await tx.$queryRaw<Row[]>`
          SELECT 'window ' || id AS subject, '>= 0' AS expected,
                 consumed::text || ' / ' || reserved::text AS actual
            FROM supply_quota_windows WHERE consumed < 0 OR reserved < 0
          UNION ALL
          SELECT 'bucket ' || window_id, '>= 0', amount::text
            FROM supply_quota_buckets WHERE amount < 0`;
        // Exactly one usage row per closed attempt, and its estimate taken back when replaced.
        const usage = await tx.$queryRaw<Row[]>`
          SELECT 'reservation ' || r.id AS subject,
                 CASE r.state WHEN 'SETTLED' THEN 'one USAGE' WHEN 'RECONCILE' THEN 'one RECOVERED'
                   ELSE 'no net usage' END AS expected,
                 r.state::text || ': ' || COALESCE(string_agg(e.kind::text, ',' ORDER BY e.kind), 'none') AS actual
            FROM supply_capacity_reservations r
            LEFT JOIN supply_usage_events e ON e.reservation_id = r.id
           GROUP BY r.id
          HAVING COUNT(*) FILTER (WHERE e.kind = 'USAGE') <> (r.state = 'SETTLED')::int
              OR COUNT(*) FILTER (WHERE e.kind = 'RECOVERED')
                 - COUNT(*) FILTER (WHERE e.kind = 'REVERSAL') <> (r.state = 'RECONCILE')::int`;
        const attempts = await this.attemptsWithoutReservation(tx);
        const overdueHolds = await tx.$queryRaw<Row[]>`
          SELECT 'reservation ' || id AS subject, 'closed by the sweeper' AS expected,
                 'HELD, expired ' || expires_at::text AS actual
            FROM supply_capacity_reservations WHERE state = 'HELD' AND expires_at < ${overdue}`;
        // What stands on a cap is what its reservations hold, cost and may have cost; and every
        // overflow is closed with its reservation.
        const caps = await tx.$queryRaw<Row[]>`
          SELECT 'overflow cap ' || c.id AS subject,
                 COALESCE(u.held, 0) || ' / ' || COALESCE(u.spent, 0) || ' / ' || COALESCE(u.open, 0) AS expected,
                 c.held_cost || ' / ' || c.spent_cost || ' / ' || c.open_cost AS actual
            FROM supply_overflow_caps c
            LEFT JOIN (SELECT cap_id,
                              SUM(held_cost) FILTER (WHERE split IS NULL) AS held,
                              SUM(cost) FILTER (WHERE split IS NOT NULL) AS spent,
                              SUM(open_cost) FILTER (WHERE split = 'UNKNOWN' AND resolved_at IS NULL) AS open
                         FROM supply_overflow_usages, unnest(cap_ids) AS cap_id
                        GROUP BY cap_id) u ON u.cap_id = c.id
           WHERE (c.held_cost, c.spent_cost, c.open_cost)
                 IS DISTINCT FROM (COALESCE(u.held, 0), COALESCE(u.spent, 0), COALESCE(u.open, 0))
          UNION ALL
          SELECT 'overflow of ' || u.reservation_id, r.state::text, COALESCE(u.split::text, 'HELD')
            FROM supply_overflow_usages u
            JOIN supply_capacity_reservations r ON r.id = u.reservation_id
           WHERE (r.state = 'HELD') <> (u.split IS NULL)
              OR (r.state = 'RELEASED' AND u.split = 'KNOWN')`;
        const byNumber = [
          heldAmounts,
          inFlight,
          negative,
          [...usage, ...attempts],
          overdueHolds,
          caps,
        ];
        return byNumber.flatMap((rows, i) => rows.map((row) => ({ invariant: i + 1, ...row })));
      },
      { isolationLevel: 'RepeatableRead', maxWait: 15_000, timeout: 60_000 },
    );
  }

  /**
   * A finished gateway request and its capacity reservations tell the same story. A reservation
   * without an attempt row is normal only when it was released or recovered after a crash. A
   * request given up without a dispatch mark sent nothing; when an operator has closed what was
   * recovered of it by keeping the estimate, that is no attempt either. Stated or measured usage
   * of such a request is a contradiction and stays a difference.
   */
  private async attemptsWithoutReservation(
    tx: Pick<PrismaService['client'], '$queryRaw'>,
  ): Promise<Row[]> {
    return tx.$queryRaw<Row[]>`
      SELECT 'attempt ' || a.request_id || '#' || a.sequence AS subject,
             'one capacity reservation' AS expected, 'none' AS actual
        FROM gateway_attempts a
       WHERE a.cost_basis = 'FIXED_CAPACITY'
         AND NOT EXISTS (SELECT 1 FROM supply_capacity_reservations r
                          WHERE r.request_id = a.request_id AND r.attempt = a.sequence
                            AND r.account_id = a.supply_account_id)
      UNION ALL
      SELECT 'reservation ' || r.id, 'a gateway attempt', 'none'
        FROM supply_capacity_reservations r
        JOIN gateway_requests g ON g.id = r.request_id AND g.completed_at IS NOT NULL
       WHERE r.state = 'SETTLED'
         AND (g.status = 'FAILED' AND g.error_code = 'abandoned' AND g.dispatched_at IS NULL
              AND r.state_reason = 'RESOLVED_BY_OPERATOR'
              AND r.usage_source = 'ESTIMATED') IS NOT TRUE
         AND NOT EXISTS (SELECT 1 FROM gateway_attempts a
                          WHERE a.request_id = r.request_id AND a.sequence = r.attempt)`;
  }
}
