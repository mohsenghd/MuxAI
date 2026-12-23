// Opens incidents. They are read, acknowledged and resolved in supply/routing.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, EVENT_BUS } from '@muxai/contracts';
import type { Clock, EventBus, IncidentInput } from '@muxai/contracts';
import { PrismaService } from '../../../common/prisma.service.ts';

const MAX_DETAIL = 500;

@Injectable()
export class SupplyIncidentsService {
  private readonly logger = new Logger('SupplyIncidents');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EVENT_BUS) private readonly events: EventBus,
  ) {}

  /**
   * With `modelId` the account is not used for this model until the incident is resolved.
   * A repetition is counted on the unresolved incident of the same subject, code and model.
   */
  async open(input: IncidentInput): Promise<string> {
    const now = this.clock.now();
    const subject = input.accountId
      ? `account:${input.accountId}`
      : input.agreementId
        ? `agreement:${input.agreementId}`
        : `provider:${input.providerId ?? 'none'}`;
    const openKey = [subject, input.code, ...(input.modelId ? [input.modelId] : [])].join(':');
    const detail = input.detail.slice(0, MAX_DETAIL);
    const row = await this.prisma.client.supplyIncident.upsert({
      where: { openKey },
      create: {
        accountId: input.accountId,
        agreementId: input.agreementId,
        providerId: input.providerId,
        failureClass: input.failureClass,
        code: input.code,
        modelId: input.modelId ?? null,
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
