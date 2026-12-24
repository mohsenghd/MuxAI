// Health of every supply account: what traffic showed, what the free check showed, and what the
// capacity engine and the inventory say. Every figure is measured; what is unknown is null.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type {
  AgreementView,
  AvailabilityView,
  Clock,
  SupplyAccountSummary,
  SupplyFailureClass,
  SupplySourceHealthDto,
  SupplySourceHealthQuery,
  SupplySourceRef,
} from '@muxai/contracts';
import type { SupplySourceCheck } from '@muxai/database';
import { routeStateKey, type RouteSnapshot } from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { isDemoProvider } from '../../gateway/catalog.service.ts';
import { RouteStateService } from '../../gateway/state/route-state.service.ts';
import { SupplyPorts } from '../../gateway/supply/supply-ports.service.ts';

const HOUR_MS = 3_600_000;

interface Traffic {
  account_id: string;
  attempts: number;
  failures: number;
  latency: number | null;
  first_content: number | null;
  last_success: Date | null;
  last_failure: Date | null;
  last_class: string | null;
}

@Injectable()
export class SourceHealthService {
  private readonly logger = new Logger('SourceHealth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly state: RouteStateService,
    private readonly ports: SupplyPorts,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: SupplySourceHealthQuery): Promise<SupplySourceHealthDto[]> {
    const accounts = ((await this.ports.directory?.accountSummaries()) ?? []).filter(
      (account) =>
        account.archivedAt === null &&
        (!query.providerId || account.providerId === query.providerId) &&
        (!query.poolId || account.poolIds.includes(query.poolId)),
    );
    if (accounts.length === 0) return [];
    const ids = accounts.map((account) => account.id);
    const { client } = this.prisma;
    const [providers, traffic, checks, incidents, capacity, agreements] = await Promise.all([
      client.gatewayProvider.findMany({
        where: { id: { in: [...new Set(accounts.map((account) => account.providerId))] } },
        select: { id: true, kind: true, options: true, routes: { select: { id: true } } },
      }),
      this.traffic(ids),
      client.supplySourceCheck.findMany({ where: { accountId: { in: ids } } }),
      client.supplyIncident.findMany({
        where: { accountId: { in: ids }, status: { not: 'RESOLVED' } },
        select: { accountId: true, failureClass: true },
      }),
      this.capacityOf(ids),
      this.agreementsOf(accounts),
    ]);
    const providerBy = new Map(providers.map((provider) => [provider.id, provider]));
    const keysOf = (account: SupplyAccountSummary): string[] =>
      (providerBy.get(account.providerId)?.routes ?? []).map(({ id: routeId }) =>
        routeStateKey({ routeId, source: { accountId: account.id } as SupplySourceRef }),
      );
    const snapshots = await this.state.snapshot(accounts.flatMap(keysOf));
    const trafficBy = new Map(traffic.map((row) => [row.account_id, row]));
    const checkBy = new Map(checks.map((row) => [row.accountId, row]));
    const now = this.clock.now();

    return accounts.map((account): SupplySourceHealthDto => {
      const row = trafficBy.get(account.id);
      const check = checkBy.get(account.id);
      const provider = providerBy.get(account.providerId);
      const own = incidents.filter(({ accountId }) => accountId === account.id);
      const agreement = agreements.get(account.agreementId);
      const attempts = row?.attempts ?? 0;
      return {
        accountId: account.id,
        accountName: account.displayName,
        providerId: account.providerId,
        state: account.state,
        synthetic: provider ? isDemoProvider(provider) : false,
        ...breakerOf(keysOf(account).flatMap((key) => snapshots.get(key) ?? [])),
        check: check
          ? {
              ok: check.ok,
              checkedAt: check.checkedAt.toISOString(),
              latencyMs: check.latencyMs,
              failureClass: check.failureClass as SupplyFailureClass | null,
              lastSuccessAt: check.lastSuccessAt?.toISOString() ?? null,
            }
          : null,
        authentication: authenticationOf(
          own.some(({ failureClass }) => failureClass === 'AUTHENTICATION'),
          check,
          row,
        ),
        attempts,
        failures: row?.failures ?? 0,
        errorRateBps:
          attempts === 0 ? null : Math.round(((row?.failures ?? 0) * 10_000) / attempts),
        averageLatencyMs: row?.latency ?? null,
        averageFirstContentMs: row?.first_content ?? null,
        lastSuccessAt: row?.last_success?.toISOString() ?? null,
        lastFailureAt: row?.last_failure?.toISOString() ?? null,
        lastFailureClass: (row?.last_class ?? null) as SupplyFailureClass | null,
        capacity: capacityDto(capacity?.get(account.id)),
        agreement: agreement
          ? {
              id: agreement.id,
              status: agreement.status,
              validTo: agreement.validTo,
              valid: isValid(agreement, now),
            }
          : null,
        termEndsAt: account.termEndsAt,
        openIncidents: own.length,
      };
    });
  }

  /** Attempts the customer aborted say nothing about the account. */
  private traffic(accountIds: string[]): Promise<Traffic[]> {
    const now = this.clock.now().getTime();
    const hourAgo = new Date(now - HOUR_MS);
    const dayAgo = new Date(now - 24 * HOUR_MS);
    return this.prisma.client.$queryRaw<Traffic[]>`
      SELECT supply_account_id AS account_id,
             (count(*) FILTER (WHERE started_at >= ${hourAgo}))::int AS attempts,
             (count(*) FILTER (WHERE started_at >= ${hourAgo} AND result <> 'success'))::int AS failures,
             round(avg(total_ms) FILTER (WHERE started_at >= ${hourAgo} AND result = 'success'))::int AS latency,
             round(avg(first_byte_ms) FILTER (WHERE started_at >= ${hourAgo} AND result = 'success'))::int AS first_content,
             max(started_at) FILTER (WHERE result = 'success') AS last_success,
             max(started_at) FILTER (WHERE result <> 'success') AS last_failure,
             (array_agg(failure_class ORDER BY started_at DESC)
               FILTER (WHERE result <> 'success' AND failure_class IS NOT NULL))[1] AS last_class
        FROM gateway_attempts
       WHERE supply_account_id = ANY(${accountIds}) AND started_at >= ${dayAgo}
         AND result <> 'aborted'
       GROUP BY supply_account_id`;
  }

  private async capacityOf(ids: string[]): Promise<Map<string, AvailabilityView> | null> {
    try {
      return (await this.ports.capacity?.availability(ids)) ?? null;
    } catch (error) {
      this.logger.error(`capacity not readable: ${describeError(error)}`);
      return null;
    }
  }

  private async agreementsOf(
    accounts: readonly SupplyAccountSummary[],
  ): Promise<Map<string, AgreementView>> {
    const views = await Promise.all(
      [...new Set(accounts.map((account) => account.agreementId))].map((id) =>
        this.ports.directory?.agreement(id),
      ),
    );
    return new Map(views.flatMap((view) => (view ? [[view.id, view] as const] : [])));
  }
}

const SEVERITY: readonly RouteSnapshot['breaker'][] = ['closed', 'half_open', 'open'];

function breakerOf(
  states: RouteSnapshot[],
): Pick<SupplySourceHealthDto, 'breaker' | 'pausedUntil'> {
  const pauses = states.flatMap(({ pausedUntil }) => pausedUntil ?? []);
  return {
    breaker: states.reduce<RouteSnapshot['breaker']>(
      (worst, { breaker }) =>
        SEVERITY.indexOf(breaker) > SEVERITY.indexOf(worst) ? breaker : worst,
      'closed',
    ),
    pausedUntil: pauses.length === 0 ? null : new Date(Math.max(...pauses)).toISOString(),
  };
}

function authenticationOf(
  openIncident: boolean,
  check: SupplySourceCheck | undefined,
  traffic: Traffic | undefined,
): SupplySourceHealthDto['authentication'] {
  if (openIncident || check?.failureClass === 'AUTHENTICATION') return 'failed';
  return check?.ok || traffic?.last_success ? 'valid' : 'unknown';
}

function capacityDto(view: AvailabilityView | undefined): SupplySourceHealthDto['capacity'] {
  if (!view) return null;
  const syncs = view.windows.flatMap(({ lastSyncAt }) => lastSyncAt ?? []).sort();
  return {
    admits: view.admits,
    reason: view.refusal?.reason ?? null,
    inFlight: view.inFlight,
    maxConcurrency: view.maxConcurrency,
    utilizationBps: view.tightest?.utilizationBps ?? null,
    lastSyncAt: syncs.at(-1) ?? null,
    confidence: view.confidence,
    holds: view.holds.length,
  };
}

const isValid = ({ status, validFrom, validTo }: AgreementView, now: Date): boolean =>
  status === 'APPROVED' &&
  validFrom !== null &&
  new Date(validFrom) <= now &&
  (validTo === null || now < new Date(validTo));
