// What operators watch while they change a pool: configured beside observed shares, and an account
// that was paused running empty. Reads only; pausing itself belongs to the inventory.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, CLOCK, ROUTABLE_ACCOUNT_STATES } from '@muxai/contracts';
import type {
  AccountDrainDto,
  AvailabilityView,
  Clock,
  PoolSharesDto,
  PoolSharesQuery,
  RoutingDrainQuery,
} from '@muxai/contracts';
import { Prisma } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { RoutingPoliciesService } from '../../gateway/supply/routing-policies.service.ts';
import { SupplyPorts } from '../../gateway/supply/supply-ports.service.ts';

type Row = PoolSharesDto['rows'][number];

interface Member {
  account_id: string;
  weight: number;
  receiving: boolean;
  updated_at: Date;
}
interface Observed {
  account_id: string;
  served: number;
  via_failover: number;
}

@Injectable()
export class PoolOperationsService {
  private readonly logger = new Logger('PoolOperations');

  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: RoutingPoliciesService,
    private readonly ports: SupplyPorts,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async shares(poolId: string, { hours, modelId }: PoolSharesQuery): Promise<PoolSharesDto> {
    const { client } = this.prisma;
    const to = this.clock.now();
    const from = new Date(to.getTime() - hours * 3_600_000);
    if (!(await this.ports.directory?.pools([poolId]))?.some(({ id }) => id === poolId))
      throw AppError.notFound('Pool not found');
    const [book, members, observed, changes, accounts] = await Promise.all([
      this.policies.active(),
      client.$queryRaw<Member[]>`
        SELECT m.account_id, m.weight, m.updated_at, (m.enabled AND a.routing_enabled) AS receiving
          FROM supply_pool_members m JOIN supply_accounts a ON a.id = m.account_id
         WHERE m.pool_id = ${poolId} AND a.archived_at IS NULL`,
      client.$queryRaw<Observed[]>`
        SELECT a.supply_account_id AS account_id, count(*)::int AS served,
               (count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM gateway_attempts e
                  WHERE e.request_id = a.request_id AND e.sequence < a.sequence
                    AND (e.route_id <> a.route_id
                         OR e.supply_account_id IS DISTINCT FROM a.supply_account_id)
               )))::int AS via_failover
          FROM gateway_attempts a JOIN gateway_requests r ON r.id = a.request_id
         WHERE a.pool_id = ${poolId} AND a.result = 'success' AND a.supply_account_id IS NOT NULL
           AND a.started_at >= ${from} AND a.started_at <= ${to}
           ${modelId ? Prisma.sql`AND r.model_id = ${modelId}` : Prisma.empty}
         GROUP BY 1`,
      client.supplyRoutingPolicy.findMany({
        where: { scope: 'POOL', scopeId: poolId, activatedAt: { gte: from, lte: to } },
        select: { activatedAt: true },
      }),
      this.ports.directory?.accountSummaries(),
    ]);
    const { policyId, version, strategy } = book.pool(poolId);
    const names = new Map(accounts?.map(({ id, displayName }) => [id, displayName]));
    const total = observed.reduce((sum, { served }) => sum + served, 0);
    const configured = configuredShares(strategy, members);
    const ids = new Set([...members, ...observed].map((row) => row.account_id));
    const rows = [...ids].map((accountId): Row => {
      const member = members.find((row) => row.account_id === accountId);
      const seen = observed.find((row) => row.account_id === accountId);
      const configuredShareBps = configured.get(accountId) ?? null;
      const served = seen?.served ?? 0;
      const observedShareBps = total === 0 ? null : Math.round((served * 10_000) / total);
      return {
        accountId,
        accountName: names.get(accountId) ?? null,
        member: member !== undefined,
        receiving: member?.receiving ?? false,
        weight: member?.weight ?? null,
        configuredShareBps,
        observedRequests: served,
        observedShareBps,
        deviationBps:
          configuredShareBps === null || observedShareBps === null
            ? null
            : observedShareBps - configuredShareBps,
        viaFailover: seen?.via_failover ?? 0,
      };
    });
    const changed = [
      ...members.map((member) => member.updated_at.getTime()),
      ...changes.map(({ activatedAt }) => activatedAt?.getTime() ?? 0),
    ].filter((time) => time >= from.getTime() && time <= to.getTime());
    return {
      poolId,
      from: from.toISOString(),
      to: to.toISOString(),
      policy: { policyId, version, strategy },
      changedAt: changed.length === 0 ? null : new Date(Math.max(...changed)).toISOString(),
      observedRequests: total,
      rows: rows.sort(
        (a, b) => b.observedRequests - a.observedRequests || (a.accountId < b.accountId ? -1 : 1),
      ),
    };
  }

  async drain({ accountId, poolId }: RoutingDrainQuery): Promise<AccountDrainDto[]> {
    const accounts = (
      (await this.ports.directory?.accountSummaries(accountId ? [accountId] : undefined)) ?? []
    ).filter(
      (account) => account.archivedAt === null && (!poolId || account.poolIds.includes(poolId)),
    );
    if (accountId && accounts.length === 0) throw AppError.notFound('Supply account not found');
    const ids = accounts.map(({ id }) => id);
    if (ids.length === 0) return [];
    // The switches first: a request that is counted afterwards was admitted before them.
    const [inPool, connections] = await Promise.all([
      this.prisma.client.$queryRaw<{ account_id: string }[]>`
        SELECT DISTINCT m.account_id
          FROM supply_pool_members m JOIN supply_pools p ON p.id = m.pool_id
         WHERE m.account_id = ANY(${ids}) AND m.enabled AND p.status = 'ACTIVE'`,
      this.prisma.client.gatewayProvider.findMany({
        where: { id: { in: [...new Set(accounts.map(({ providerId }) => providerId))] } },
        select: {
          id: true,
          enabled: true,
          routes: { where: { enabled: true }, select: { id: true }, take: 1 },
        },
      }),
    ]);
    const connectionOf = new Map(connections.map((connection) => [connection.id, connection]));
    const pooled = new Set(inPool.map((row) => row.account_id));
    const capacity = await this.capacityOf(ids);
    const measuredAt = this.clock.now().toISOString();
    return accounts.map((account): AccountDrainDto => {
      const view = capacity?.get(account.id);
      const stoppedBy: AccountDrainDto['stoppedBy'] = [];
      if (!account.routingEnabled) stoppedBy.push('ROUTING_DISABLED');
      if (!SELECTABLE.includes(account.state)) stoppedBy.push('ACCOUNT_STATE');
      if (!pooled.has(account.id)) stoppedBy.push('NO_ACTIVE_POOL');
      if (view && view.holds.length > 0) stoppedBy.push('HOLD');
      const connection = connectionOf.get(account.providerId);
      if (!connection?.enabled) stoppedBy.push('CONNECTION_DISABLED');
      if (!connection?.routes.length) stoppedBy.push('NO_ACTIVE_MODEL');
      const inFlight = view?.inFlight ?? null;
      return {
        accountId: account.id,
        accountName: account.displayName,
        selectable: stoppedBy.length === 0,
        stoppedBy,
        inFlight,
        drained: stoppedBy.length > 0 && inFlight === 0,
        measuredAt,
      };
    });
  }

  private async capacityOf(ids: string[]): Promise<Map<string, AvailabilityView> | null> {
    try {
      return (await this.ports.capacity?.availability(ids)) ?? null;
    } catch (error) {
      this.logger.error(`capacity not readable: ${describeError(error)}`);
      return null;
    }
  }
}

/** As the eligibility check: the exhausted state lags behind the end of a quota window. */
const SELECTABLE: readonly string[] = [...ROUTABLE_ACCOUNT_STATES, 'QUOTA_EXHAUSTED'];

/** Shares that follow from the settings alone. Weight zero stands by beside any other weight. */
function configuredShares(strategy: string, members: readonly Member[]): Map<string, number> {
  if (strategy !== 'WEIGHTED' && strategy !== 'ROUND_ROBIN') return new Map();
  const receiving = members.filter((member) => member.receiving);
  const standbyOnly = receiving.every(({ weight }) => weight === 0);
  const partOf = ({ weight }: Member): number => {
    if (standbyOnly) return 1;
    return strategy === 'WEIGHTED' ? weight : Math.min(weight, 1);
  };
  const sum = receiving.reduce((total, member) => total + partOf(member), 0);
  return new Map(
    receiving.map((member) => [member.account_id, Math.round((partOf(member) * 10_000) / sum)]),
  );
}
