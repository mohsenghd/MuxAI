import { Inject, Injectable } from '@nestjs/common';
import { AppError, appliedPoolPolicySchema, CLOCK, routingCandidateSchema } from '@muxai/contracts';
import type {
  ApiPage,
  Clock,
  RoutingDecisionDto,
  RoutingDecisionQuery,
  RoutingDistributionDto,
  RoutingDistributionQuery,
} from '@muxai/contracts';
import { Prisma, type SupplyRoutingDecision } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';

interface SourceRow {
  route_id: string;
  provider_id: string;
  account_id: string | null;
  pool_id: string | null;
  attempts: number;
  successes: number;
  failures: number;
  latency: number | null;
  first_content: number | null;
}

@Injectable()
export class DecisionsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: RoutingDecisionQuery): Promise<ApiPage<RoutingDecisionDto>> {
    const { cursor, limit, modelId, workspaceId, accountId, outcome } = query;
    const rows = await this.prisma.client.supplyRoutingDecision.findMany({
      where: {
        ...(modelId ? { modelId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(accountId ? { chosenAccountId: accountId } : {}),
        ...(outcome ? { outcome } : {}),
        ...afterCursor('createdAt', cursor),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return toPage(rows, limit, (row) => row.createdAt, toDto);
  }

  async get(requestId: string): Promise<RoutingDecisionDto> {
    const row = await this.prisma.client.supplyRoutingDecision.findUnique({ where: { requestId } });
    if (!row) throw AppError.notFound('Routing decision not found');
    return toDto(row);
  }

  async distribution(query: RoutingDistributionQuery): Promise<RoutingDistributionDto> {
    const { hours, modelId, poolId } = query;
    const { client } = this.prisma;
    const to = this.clock.now();
    const from = new Date(to.getTime() - hours * 3_600_000);
    const [rows, outcomes, withFailover, refusals] = await Promise.all([
      client.$queryRaw<SourceRow[]>`
        SELECT a.route_id, a.provider_id, a.supply_account_id AS account_id, a.pool_id,
               count(*)::int AS attempts,
               (count(*) FILTER (WHERE a.result = 'success'))::int AS successes,
               (count(*) FILTER (WHERE a.result NOT IN ('success', 'aborted')))::int AS failures,
               round(avg(a.total_ms) FILTER (WHERE a.result = 'success'))::int AS latency,
               round(avg(a.first_byte_ms) FILTER (WHERE a.result = 'success'))::int AS first_content
          FROM gateway_attempts a
          JOIN gateway_requests r ON r.id = a.request_id
         WHERE a.started_at >= ${from} AND a.started_at <= ${to}
           ${modelId ? Prisma.sql`AND r.model_id = ${modelId}` : Prisma.empty}
           ${poolId ? Prisma.sql`AND a.pool_id = ${poolId}` : Prisma.empty}
         GROUP BY 1, 2, 3, 4
         ORDER BY successes DESC, 1, 3, 4`,
      client.supplyRoutingDecision.groupBy({
        by: ['outcome'],
        where: decisionsIn(from, to, query),
        _count: true,
      }),
      client.supplyRoutingDecision.count({
        where: { ...decisionsIn(from, to, query), failovers: { gt: 0 } },
      }),
      client.$queryRaw<{ reason: string; count: number }[]>`
        SELECT reason, count(*)::int AS count
          FROM supply_routing_decisions d,
               LATERAL jsonb_array_elements(d.candidates) AS c,
               LATERAL (SELECT COALESCE(c ->> 'reason', c ->> 'skipped') AS reason) AS r
         WHERE d.created_at >= ${from} AND d.created_at <= ${to} AND reason IS NOT NULL
           ${modelId ? Prisma.sql`AND d.model_id = ${modelId}` : Prisma.empty}
           ${poolId ? Prisma.sql`AND c ->> 'poolId' = ${poolId}` : Prisma.empty}
         GROUP BY 1
         ORDER BY 2 DESC, 1`,
    ]);
    const counted = (outcome: RoutingDecisionDto['outcome']): number =>
      outcomes.find((row) => row.outcome === outcome)?._count ?? 0;
    const successes = rows.reduce((sum, row) => sum + row.successes, 0);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      requests: {
        served: counted('SERVED'),
        failed: counted('FAILED'),
        noRoute: counted('NO_ROUTE'),
        withFailover,
      },
      rows: rows.map((row) => ({
        routeId: row.route_id,
        providerId: row.provider_id,
        accountId: row.account_id,
        poolId: row.pool_id,
        attempts: row.attempts,
        successes: row.successes,
        failures: row.failures,
        shareBps: successes === 0 ? null : Math.round((row.successes * 10_000) / successes),
        averageLatencyMs: row.latency,
        averageFirstContentMs: row.first_content,
      })),
      refusals: refusals.map(({ reason, count }) => ({
        reason: routingCandidateSchema.shape.reason.unwrap().parse(reason),
        count,
      })),
    };
  }
}

const decisionsIn = (
  from: Date,
  to: Date,
  { modelId, poolId }: RoutingDistributionQuery,
): Prisma.SupplyRoutingDecisionWhereInput => ({
  createdAt: { gte: from, lte: to },
  ...(modelId ? { modelId } : {}),
  ...(poolId ? { chosenPoolId: poolId } : {}),
});

const toDto = (row: SupplyRoutingDecision): RoutingDecisionDto => ({
  id: row.id,
  requestId: row.requestId,
  workspaceId: row.workspaceId,
  modelId: row.modelId,
  surface: row.surface,
  outcome: row.outcome,
  modelPolicy: {
    policyId: row.modelPolicyId,
    version: row.modelPolicyVersion,
    strategy: row.hybridPolicy,
  },
  poolPolicies: appliedPoolPolicySchema.array().parse(row.poolPolicies),
  candidates: routingCandidateSchema.array().parse(row.candidates),
  omitted: row.omitted,
  chosen: row.chosenRouteId
    ? { routeId: row.chosenRouteId, accountId: row.chosenAccountId, poolId: row.chosenPoolId }
    : null,
  attempts: row.attempts,
  failovers: row.failovers,
  createdAt: row.createdAt.toISOString(),
});
