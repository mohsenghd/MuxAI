import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  accountQuotaQuerySchema,
  AppError,
  capacityReservationQuerySchema,
  CLOCK,
  confirmQuotaSchema,
  createQuotaDefinitionSchema,
  createSupplyHoldSchema,
  liftSupplyHoldSchema,
  quotaSummariesQuerySchema,
  resolveCapacityReservationSchema,
  supplyUsageQuerySchema,
  pageQuerySchema,
  quotaDefinitionQuerySchema,
  quotaReconciliationQuerySchema,
  supplyHoldQuerySchema,
  updateQuotaDefinitionSchema,
} from '@muxai/contracts';
import type {
  AccountQuotaDto,
  AccountQuotaSummaryDto,
  ApiData,
  ApiPage,
  CapacityInvariantDto,
  CapacityReservationDto,
  CapacityReservationQuery,
  Clock,
  ConfirmQuota,
  CreateQuotaDefinition,
  CreateSupplyHold,
  LiftSupplyHold,
  PageQuery,
  Principal,
  QuotaDefinitionDto,
  QuotaDefinitionQuery,
  QuotaReconciliationDto,
  QuotaReconciliationQuery,
  QuotaSnapshotDto,
  QuotaSummariesQuery,
  ResolveCapacityReservation,
  SupplyHoldDto,
  SupplyHoldQuery,
  SupplyUsageDto,
  SupplyUsageQuery,
  UpdateQuotaDefinition,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { CapacityInvariantsService } from './capacity-invariants.service.ts';
import { CapacityReservationsService } from './capacity-reservations.service.ts';
import { CapacityUsageService } from './capacity-usage.service.ts';
import { CapacityViewService } from './capacity-view.service.ts';
import {
  definitionDto,
  holdDto,
  quotaDto,
  quotaSummaryDto,
  reconciliationDto,
  reservationDto,
  snapshotDto,
} from './capacity.dto.ts';
import { EnforcementHoldsService } from './enforcement-holds.service.ts';
import { QuotaDefinitionsService } from './quota-definitions.service.ts';
import { SupplierReportsService } from './supplier-reports.service.ts';

/** Newest first; the cursor is the last ID of the page before. */
const paging = ({ cursor, limit }: PageQuery) => ({
  take: limit + 1,
  ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
});

function toPage<R extends { id: string }, D>(
  rows: R[],
  limit: number,
  map: (row: R) => D,
): ApiPage<D> {
  const page = rows.slice(0, limit);
  return {
    data: page.map(map),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/**
 * Whatever changes how much is served, or what counts against a limit, asks for the second factor.
 * Placing a hold does not: it only stops, and has to work at once.
 */
@RequireOperator()
@Controller('api/admin/supply')
export class SupplyCapacityController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly definitions: QuotaDefinitionsService,
    private readonly views: CapacityViewService,
    private readonly reports: SupplierReportsService,
    private readonly holds: EnforcementHoldsService,
    private readonly invariants: CapacityInvariantsService,
    private readonly reservations: CapacityReservationsService,
    private readonly usage: CapacityUsageService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get('quota-definitions')
  async listDefinitions(
    @Query(new ZodPipe(quotaDefinitionQuerySchema)) query: QuotaDefinitionQuery,
  ): Promise<ApiPage<QuotaDefinitionDto>> {
    const rows = await this.prisma.client.supplyQuotaDefinition.findMany({
      where: {
        ...(query.scope ? { scope: query.scope } : {}),
        ...(query.scopeId ? { scopeId: query.scopeId } : {}),
        ...(query.includeArchived ? {} : { archivedAt: null }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    return toPage(rows, query.limit, definitionDto);
  }

  @RequireSecondFactor()
  @Post('quota-definitions')
  async createDefinition(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createQuotaDefinitionSchema)) input: CreateQuotaDefinition,
  ): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.create(principal, input)) };
  }

  @Get('quota-definitions/:id')
  async getDefinition(@Param('id') id: string): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.get(id)) };
  }

  @RequireSecondFactor()
  @Patch('quota-definitions/:id')
  async updateDefinition(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateQuotaDefinitionSchema)) input: UpdateQuotaDefinition,
  ): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.update(principal, id, input)) };
  }

  @RequireSecondFactor()
  @Post('quota-definitions/:id/archive')
  @HttpCode(200)
  async archiveDefinition(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.archive(principal, id)) };
  }

  @Get('accounts/:id/quota')
  async accountQuota(
    @Param('id') accountId: string,
    @Query(new ZodPipe(accountQuotaQuerySchema)) query: { modelId?: string | undefined },
  ): Promise<ApiData<AccountQuotaDto>> {
    const options = query.modelId === undefined ? {} : { modelId: query.modelId };
    const view = (await this.views.availability([accountId], options)).get(accountId);
    if (!view) throw AppError.notFound('Supply account not found');
    return { data: quotaDto(view) };
  }

  @Get('accounts/:id/snapshots')
  async listSnapshots(
    @Param('id') accountId: string,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<ApiPage<QuotaSnapshotDto>> {
    const rows = await this.prisma.client.supplyQuotaSnapshot.findMany({
      where: { accountId },
      orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    return toPage(rows, query.limit, snapshotDto);
  }

  @RequireSecondFactor()
  @Post('accounts/:id/snapshots')
  @HttpCode(200)
  async confirmQuota(
    @CurrentPrincipal() principal: Principal,
    @Param('id') accountId: string,
    @Body(new OperatorTextPipe(confirmQuotaSchema)) input: ConfirmQuota,
  ): Promise<ApiData<{ ok: true }>> {
    const operatorUserId = asSession(principal).userId;
    await this.reports.record(
      accountId,
      { source: 'manual', ...input, consumed: BigInt(input.consumed), operatorUserId },
      principal,
    );
    return { data: { ok: true } };
  }

  @Get('reconciliations')
  async listReconciliations(
    @Query(new ZodPipe(quotaReconciliationQuerySchema)) query: QuotaReconciliationQuery,
  ): Promise<ApiPage<QuotaReconciliationDto>> {
    const rows = await this.prisma.client.supplyReconciliation.findMany({
      where: {
        ...(query.accountId ? { accountId: query.accountId } : {}),
        ...(query.definitionId ? { definitionId: query.definitionId } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    return toPage(rows, query.limit, reconciliationDto);
  }

  @Get('holds')
  async listHolds(
    @Query(new ZodPipe(supplyHoldQuerySchema)) query: SupplyHoldQuery,
  ): Promise<ApiPage<SupplyHoldDto>> {
    const rows = await this.prisma.client.supplyEnforcementHold.findMany({
      where: query.includeLifted ? {} : { liftedAt: null },
      orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    return toPage(rows, query.limit, holdDto);
  }

  @Post('holds')
  async createHold(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createSupplyHoldSchema)) input: CreateSupplyHold,
  ): Promise<ApiData<SupplyHoldDto>> {
    await this.definitions.assertScope(input.scope, input.scopeId);
    const id = await this.holds.place(
      { ...input, cause: 'OPERATOR', originAccountId: null },
      principal,
    );
    const hold = await this.prisma.client.supplyEnforcementHold.findUniqueOrThrow({
      where: { id },
    });
    return { data: holdDto(hold) };
  }

  @RequireSecondFactor()
  @Post('holds/:id/lift')
  @HttpCode(200)
  async liftHold(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(liftSupplyHoldSchema)) { reason }: LiftSupplyHold,
  ): Promise<ApiData<SupplyHoldDto>> {
    const operatorUserId = asSession(principal).userId;
    return { data: holdDto(await this.holds.lift(id, { operatorUserId, reason }, principal)) };
  }

  @Get('capacity/invariants')
  async checkInvariants(): Promise<ApiData<CapacityInvariantDto[]>> {
    return { data: await this.invariants.check() };
  }

  @Get('quota-summaries')
  async quotaSummaries(
    @Query(new ZodPipe(quotaSummariesQuerySchema)) { accountIds }: QuotaSummariesQuery,
  ): Promise<ApiData<AccountQuotaSummaryDto[]>> {
    const views = await this.views.availability(accountIds);
    return { data: [...views.values()].map(quotaSummaryDto) };
  }

  @Get('usage')
  async usageReport(
    @Query(new ZodPipe(supplyUsageQuerySchema)) query: SupplyUsageQuery,
  ): Promise<ApiData<SupplyUsageDto>> {
    return { data: await this.usage.report(query, this.clock.now()) };
  }

  @Get('capacity/reservations')
  async listReservations(
    @Query(new ZodPipe(capacityReservationQuerySchema)) query: CapacityReservationQuery,
  ): Promise<ApiPage<CapacityReservationDto>> {
    const rows = await this.prisma.client.supplyCapacityReservation.findMany({
      where: {
        ...(query.state ? { state: query.state } : {}),
        ...(query.accountId ? { accountId: query.accountId } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    return toPage(rows, query.limit, reservationDto);
  }

  @RequireSecondFactor()
  @Post('capacity/reservations/:id/resolve')
  @HttpCode(200)
  async resolveReservation(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(resolveCapacityReservationSchema)) input: ResolveCapacityReservation,
  ): Promise<ApiData<CapacityReservationDto>> {
    const review = { operatorUserId: asSession(principal).userId, reason: input.reason };
    return { data: reservationDto(await this.reservations.resolve(id, input, review, principal)) };
  }
}
