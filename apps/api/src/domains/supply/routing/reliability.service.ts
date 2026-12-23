// Measured reliability of supply accounts over a range, for procurement planning.
import { Injectable } from '@nestjs/common';
import type {
  SourceReliability,
  SupplyFailureClass,
  SupplyReliabilityPort,
} from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';

interface Row {
  account_id: string;
  attempts: number;
  failures: number;
  latency: number | null;
  last_success: Date | null;
  last_class: string | null;
  incidents: number;
}

@Injectable()
export class ReliabilityService implements SupplyReliabilityPort {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Counts, error rate and latency are those of `[from, to)`; the last success and failure are the
   * latest before `to`, however old. Attempts the customer aborted say nothing about the account
   * and are not counted. `openIncidents` is the present number.
   */
  async reliability({
    accountIds,
    from,
    to,
  }: {
    accountIds: readonly string[];
    from: Date;
    to: Date;
  }): Promise<Map<string, SourceReliability>> {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.client.$queryRaw<Row[]>`
      SELECT account.id AS account_id, traffic.attempts, traffic.failures,
             traffic.latency, success.started_at AS last_success,
             failure.failure_class::text AS last_class, incident.open AS incidents
        FROM unnest(${ids}::text[]) AS account(id)
       CROSS JOIN LATERAL (
         SELECT EXISTS (SELECT 1 FROM gateway_attempts a
                         WHERE a.supply_account_id = account.id AND a.started_at < ${to}) AS attempted
       ) ever
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS attempts,
                (count(*) FILTER (WHERE result <> 'success'))::int AS failures,
                round(avg(total_ms) FILTER (WHERE result = 'success'))::int AS latency
           FROM gateway_attempts a
          WHERE a.supply_account_id = account.id AND a.result <> 'aborted'
            AND a.started_at >= ${from} AND a.started_at < ${to}
       ) traffic
        LEFT JOIN LATERAL (
         SELECT started_at FROM gateway_attempts a
          WHERE a.supply_account_id = account.id AND a.result = 'success' AND a.started_at < ${to}
          ORDER BY a.started_at DESC LIMIT 1
       ) success ON true
        LEFT JOIN LATERAL (
         SELECT failure_class FROM gateway_attempts a
          WHERE a.supply_account_id = account.id AND a.result NOT IN ('success', 'aborted')
            AND a.failure_class IS NOT NULL AND a.started_at < ${to}
          ORDER BY a.started_at DESC LIMIT 1
       ) failure ON true
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS open FROM supply_incidents i
          WHERE i.account_id = account.id AND i.status <> 'RESOLVED'
       ) incident
       WHERE ever.attempted OR incident.open > 0`;
    return new Map(
      rows.map((row): [string, SourceReliability] => [
        row.account_id,
        {
          attempts: row.attempts,
          failures: row.failures,
          errorRateBps:
            row.attempts === 0 ? null : Math.round((row.failures * 10_000) / row.attempts),
          averageLatencyMs: row.latency,
          lastSuccessAt: row.last_success?.toISOString() ?? null,
          lastFailureClass: row.last_class as SupplyFailureClass | null,
          openIncidents: row.incidents,
        },
      ]),
    );
  }
}
