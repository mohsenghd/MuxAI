import { Injectable } from '@nestjs/common';
import type {
  AttemptOutcome,
  IncidentInput,
  SupplyHealthPort,
  SupplySourceRef,
} from '@muxai/contracts';
import { routeStateKey, type RouteOutcome } from '@muxai/gateway';
import { RouteStateService } from '../../gateway/state/route-state.service.ts';
import { SupplyIncidentsService } from '../../gateway/supply/supply-incidents.service.ts';

/** Pause of a source the supplier found too busy, when the outcome names no time. */
const BUSY_PAUSE_MS = 500;

@Injectable()
export class SupplyHealthService implements SupplyHealthPort {
  constructor(
    private readonly state: RouteStateService,
    private readonly incidents: SupplyIncidentsService,
  ) {}

  /**
   * Adds an outcome observed outside the router to the source's breaker and statistics. The router
   * feeds the same state itself with every attempt: reporting one of those would count it twice.
   */
  async report(source: SupplySourceRef, outcome: AttemptOutcome): Promise<void> {
    await this.state.release(
      {
        routeId: routeStateKey({ routeId: source.routeId, source }),
        leaseId: `report:${outcome.requestId}`,
        maxConcurrency: null,
        ttlMs: 0,
      },
      toRouteOutcome(outcome),
    );
  }

  openIncident(input: IncidentInput): Promise<string> {
    return this.incidents.open(input);
  }
}

function toRouteOutcome(outcome: AttemptOutcome): RouteOutcome {
  switch (outcome.result) {
    case 'success':
      return { kind: 'success', latencyMs: outcome.firstByteMs ?? outcome.totalMs };
    case 'rate_limited':
      return { kind: 'rate_limited', pauseMs: BUSY_PAUSE_MS };
    case 'error':
    case 'timeout':
      return { kind: 'failure' };
    case 'aborted':
      return { kind: 'neutral' };
  }
}
