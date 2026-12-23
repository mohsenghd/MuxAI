import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  accountQuotaQuerySchema,
  AppError,
  confirmQuotaSchema,
  createQuotaDefinitionSchema,
  createSupplyHoldSchema,
  liftSupplyHoldSchema,
  pageQuerySchema,
  quotaDefinitionQuerySchema,
  quotaReconciliationQuerySchema,
  supplyHoldQuerySchema,
  updateQuotaDefinitionSchema,
} from '@muxai/contracts';
import type {
  AccountQuotaDto,
  ApiData,
  ApiPage,
  CapacityInvariantDto,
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
  SupplyHoldDto,
  SupplyHoldQuery,
  UpdateQuotaDefinition,
} from '@muxai/contracts';
import { asSession, CurrentPrincipal, RequireOperator } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { CapacityInvariantsService } from './capacity-invariants.service.ts';
import { CapacityViewService } from './capacity-view.service.ts';
import { definitionDto, holdDto, quotaDto, reconciliationDto, snapshotDto } from './capacity.dto.ts';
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
  return { data: page.map(map), nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null };
}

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

  @Post('quota-definitions')
  async createDefinition(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createQuotaDefinitionSchema)) input: CreateQuotaDefinition,
  ): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.create(principal, input)) };
  }

  @Get('quota-definitions/:id')
  async getDefinition(@Param('id') id: string): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.get(id)) };
  }

  @Patch('quota-definitions/:id')
  async updateDefinition(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateQuotaDefinitionSchema)) input: UpdateQuotaDefinition,
  ): Promise<ApiData<QuotaDefinitionDto>> {
    return { data: definitionDto(await this.definitions.update(principal, id, input)) };
  }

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

  @Post('accounts/:id/snapshots')
  @HttpCode(200)
  async confirmQuota(
    @CurrentPrincipal() principal: Principal,
    @Param('id') accountId: string,
    @Body(new ZodPipe(confirmQuotaSchema)) input: ConfirmQuota,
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
    @Body(new ZodPipe(createSupplyHoldSchema)) input: CreateSupplyHold,
  ): Promise<ApiData<SupplyHoldDto>> {
    await this.definitions.assertScope(input.scope, input.scopeId);
    const id = await this.holds.place(
      { ...input, cause: 'OPERATOR', originAccountId: null },
      principal,
    );
    const hold = await this.prisma.client.supplyEnforcementHold.findUniqueOrThrow({ where: { id } });
    return { data: holdDto(hold) };
  }

  @Post('holds/:id/lift')
  @HttpCode(200)
  async liftHold(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(liftSupplyHoldSchema)) { reason }: LiftSupplyHold,
  ): Promise<ApiData<SupplyHoldDto>> {
    const operatorUserId = asSession(principal).userId;
    return { data: holdDto(await this.holds.lift(id, { operatorUserId, reason }, principal)) };
  }

  @Get('capacity/invariants')
  async checkInvariants(): Promise<ApiData<CapacityInvariantDto[]>> {
    return { data: await this.invariants.check() };
  }
}
