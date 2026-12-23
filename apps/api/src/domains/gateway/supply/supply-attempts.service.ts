// Connects the router's attempts on capacity-type sources to the supply ports.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK } from '@muxai/contracts';
import type { Clock, NormalizedUsage, UsageEstimate } from '@muxai/contracts';
import {
  supplyRejection,
  type RouteCandidate,
  type SupplyCriteria,
  type SupplyExecution,
} from '@muxai/gateway';
import { describeError } from '../../../common/logging/redact.ts';
import { capacityEstimate } from './capacity-estimate.ts';
import { SupplyEnforcementService } from './supply-enforcement.service.ts';
import { SupplyPorts } from './supply-ports.service.ts';
import { SupplySourcesService } from './supply-sources.service.ts';

@Injectable()
export class SupplyAttemptsService {
  private readonly logger = new Logger('SupplyAttempts');

  constructor(
    private readonly ports: SupplyPorts,
    private readonly sources: SupplySourcesService,
    private readonly enforcement: SupplyEnforcementService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** `null` = the supply domain is not there; the router then skips capacity-type sources. */
  execution(input: {
    requestId: string;
    criteria: SupplyCriteria;
    estimate: UsageEstimate;
    countedUsage: () => NormalizedUsage;
    onRefused: NonNullable<SupplyExecution['onRefused']>;
  }): SupplyExecution | null {
    const { directory, capacity } = this.ports;
    if (!directory || !capacity) return null;
    const { requestId, criteria, estimate, countedUsage, onRefused } = input;
    return {
      capacity,
      credentialsOf: (accountId) => directory.credentialsOf(accountId),
      modelId: criteria.modelId,
      workspaceId: criteria.workspaceId,
      estimate: capacityEstimate(estimate),
      countedUsage,
      recheck: async (route) => {
        if (!route.supply || route.supply === 'unavailable')
          return { reason: 'agreement_inactive' };
        const facts = await this.sources.refreshed(route, route.supply, criteria);
        if (typeof facts === 'string') return { reason: facts };
        return supplyRejection(route.source, facts, { ...criteria, at: this.clock.now() });
      },
      onRefused: (route, reason, clause, reservationId) => {
        this.logger.warn(
          `request=${requestId} ${describeSource(route, reservationId)} skipped: ${reason}`,
        );
        onRefused(route, reason, clause);
      },
      onError: (route, what, error, reservationId) =>
        this.logger.error(
          `request=${requestId} ${describeSource(route, reservationId)} could not ${what}: ${describeError(error)}`,
        ),
      onFailure: (route, failureClass, failure) =>
        this.enforcement.enforce(
          {
            accountId: route.source?.accountId ?? '',
            agreementId: route.source?.agreementId ?? null,
            providerId: route.providerId,
            quotaGroupIds:
              (route.supply !== 'unavailable' && route.supply?.view?.quotaGroupIds) || [],
            modelId: criteria.modelId,
            requestId,
          },
          failureClass,
          failure && (failure.detail ?? failure.code),
        ),
    };
  }
}

/** For log lines. Names only: neither a credential nor anything the supplier said. */
export function describeSource(
  route: Pick<RouteCandidate, 'routeId' | 'source'>,
  reservationId?: string | null,
): string {
  const { accountId, poolId } = route.source ?? {};
  return `route=${route.routeId} account=${accountId ?? '-'} pool=${poolId ?? '-'} capacityReservation=${reservationId ?? '-'}`;
}
