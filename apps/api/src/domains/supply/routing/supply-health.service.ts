import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, EVENT_BUS } from '@muxai/contracts';
import type {
  AttemptOutcome,
  Clock,
  EventBus,
  IncidentInput,
  SupplyHealthPort,
  SupplySourceRef,
} from '@muxai/contracts';
import { routeStateKey, type RouteOutcome } from '@muxai/gateway';
import { PrismaService } from '../../../common/prisma.service.ts';
import { RouteStateService } from '../../gateway/state/route-state.service.ts';

const MAX_DETAIL = 500;
/** Pause of a source the supplier found too busy, when the outcome names no time. */
const BUSY_PAUSE_MS = 500;

@Injectable()
export class SupplyHealthService implements SupplyHealthPort {
  private readonly logger = new Logger('SupplyHealth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly state: RouteStateService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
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

  async openIncident(input: IncidentInput): Promise<string> {
    const now = this.clock.now();
    const subject = input.accountId
      ? `account:${input.accountId}`
      : input.agreementId
        ? `agreement:${input.agreementId}`
        : `provider:${input.providerId ?? 'none'}`;
    const openKey = `${subject}:${input.code}`;
    const detail = input.detail.slice(0, MAX_DETAIL);
    const row = await this.prisma.client.supplyIncident.upsert({
      where: { openKey },
      create: {
        accountId: input.accountId,
        agreementId: input.agreementId,
        providerId: input.providerId,
        failureClass: input.failureClass,
        code: input.code,
        detail,
        requestId: input.requestId ?? null,
        openKey,
        openedAt: now,
        lastSeenAt: now,
      },
      update: {
        occurrences: { increment: 1 },
        lastSeenAt: now,
        detail,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
    });
    if (row.occurrences === 1) {
      this.logger.warn(`incident=${row.id} opened: ${openKey}`);
      this.events.publish({
        type: 'supply.incident_opened',
        incidentId: row.id,
        accountId: input.accountId,
        failureClass: input.failureClass,
        occurredAt: now.toISOString(),
      });
    }
    return row.id;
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
