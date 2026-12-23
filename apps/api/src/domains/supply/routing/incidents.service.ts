// Incidents as operators see and close them. Closing one says that a person has looked at it. It does
// not lift a hold and does not reactivate an account: both are decisions of their own.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, CLOCK, DIRECTORY_PORT } from '@muxai/contracts';
import type {
  ApiPage,
  AvailabilityView,
  Clock,
  DirectoryPort,
  ReasonCode,
  SessionPrincipal,
  SupplyIncidentDto,
  SupplyIncidentQuery,
} from '@muxai/contracts';
import type { Prisma, SupplyIncident } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuditedChanges } from '../../gateway/admin/audited-changes.service.ts';
import { SupplyPorts } from '../../gateway/supply/supply-ports.service.ts';
import { actionOf, refused, userNames } from './support.ts';

type Action = 'acknowledge' | 'resolve';

@Injectable()
export class IncidentsService {
  private readonly logger = new Logger('SupplyIncidents');

  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: AuditedChanges,
    private readonly ports: SupplyPorts,
    @Inject(DIRECTORY_PORT) private readonly directory: DirectoryPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: SupplyIncidentQuery): Promise<ApiPage<SupplyIncidentDto>> {
    const { cursor, limit, status, accountId, failureClass } = query;
    const rows = await this.prisma.client.supplyIncident.findMany({
      where: {
        ...(status ? { status: status === 'UNRESOLVED' ? { not: 'RESOLVED' } : status } : {}),
        ...(accountId ? { accountId } : {}),
        ...(failureClass ? { failureClass } : {}),
        ...afterCursor('openedAt', cursor),
      },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return toPage(rows, limit, (row) => row.openedAt, await this.mapper(rows.slice(0, limit)));
  }

  async get(id: string): Promise<SupplyIncidentDto> {
    const row = await this.prisma.client.supplyIncident.findUnique({ where: { id } });
    if (!row) throw AppError.notFound('Incident not found');
    return (await this.mapper([row]))(row);
  }

  acknowledge(principal: SessionPrincipal, id: string): Promise<SupplyIncidentDto> {
    return this.change(principal, id, 'acknowledge', {
      status: 'ACKNOWLEDGED',
      acknowledgedAt: this.clock.now(),
      acknowledgedByUserId: principal.userId,
    });
  }

  resolve(principal: SessionPrincipal, id: string, resolution: string): Promise<SupplyIncidentDto> {
    return this.change(principal, id, 'resolve', {
      status: 'RESOLVED',
      openKey: null,
      resolvedAt: this.clock.now(),
      resolvedByUserId: principal.userId,
      resolution,
    });
  }

  private async change(
    principal: SessionPrincipal,
    id: string,
    action: Action,
    data: Prisma.SupplyIncidentUpdateInput,
  ): Promise<SupplyIncidentDto> {
    await this.changes.run(principal, async (tx, note) => {
      await tx.$queryRaw`SELECT id FROM supply_incidents WHERE id = ${id} FOR UPDATE`;
      const row = await tx.supplyIncident.findUnique({ where: { id } });
      if (!row) throw AppError.notFound('Incident not found');
      const reason = refusalOf(action, row);
      if (reason) throw refused(action, reason);
      await tx.supplyIncident.update({ where: { id }, data });
      await note({
        action: `supply.incident.${action}d`,
        targetType: 'supply_incident',
        targetId: id,
        metadata: {
          accountId: row.accountId,
          code: row.code,
          from: row.status,
          ...(data.resolution ? { resolution: data.resolution } : {}),
        },
      });
    });
    return this.get(id);
  }

  private async mapper(rows: SupplyIncident[]) {
    const accountIds = [...new Set(rows.flatMap(({ accountId }) => accountId ?? []))];
    const [user, accounts, capacity] = await Promise.all([
      userNames(
        this.directory,
        rows.flatMap((row) => [row.acknowledgedByUserId, row.resolvedByUserId]),
      ),
      accountIds.length === 0 ? [] : this.ports.directory?.accountSummaries(accountIds),
      this.capacityOf(accountIds),
    ]);
    const names = new Map(accounts?.map((account) => [account.id, account.displayName]));
    return (row: SupplyIncident): SupplyIncidentDto => ({
      id: row.id,
      accountId: row.accountId,
      accountName: names.get(row.accountId ?? '') ?? null,
      agreementId: row.agreementId,
      providerId: row.providerId,
      modelId: row.modelId,
      failureClass: row.failureClass as SupplyIncidentDto['failureClass'],
      code: row.code,
      detail: row.detail,
      requestId: row.requestId,
      status: row.status,
      occurrences: row.occurrences,
      openedAt: row.openedAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
      acknowledgedBy: user(row.acknowledgedByUserId),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      resolvedBy: user(row.resolvedByUserId),
      resolution: row.resolution,
      openHoldIds:
        capacity &&
        (capacity.get(row.accountId ?? '')?.holds ?? [])
          .filter((hold) => hold.incidentId === row.id || hold.originAccountId === row.accountId)
          .map((hold) => hold.id),
      allowedActions: (['acknowledge', 'resolve'] as const).map((action) =>
        actionOf(action, refusalOf(action, row)),
      ),
    });
  }

  private async capacityOf(
    accountIds: string[],
  ): Promise<ReadonlyMap<string, AvailabilityView> | null> {
    if (accountIds.length === 0) return new Map();
    try {
      return (await this.ports.capacity?.availability(accountIds)) ?? null;
    } catch (error) {
      this.logger.error(`holds not readable: ${describeError(error)}`);
      return null;
    }
  }
}

function refusalOf(action: Action, { status }: SupplyIncident): ReasonCode | null {
  const possible = action === 'acknowledge' ? status === 'OPEN' : status !== 'RESOLVED';
  return possible ? null : { code: 'INCIDENT_STATUS', params: { status } };
}
