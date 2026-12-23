import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import {
  AppError,
  currentPricesQuerySchema,
  formatNanoUsd,
  parseNanoUsd,
  priceHistoryQuerySchema,
  publishPriceRequestSchema,
  publishVolumeDiscountRequestSchema,
  volumeDiscountQuerySchema,
  setModelMarginRequestSchema,
  withdrawPriceRequestSchema,
  type AdminPriceDto,
  type CurrentPricesQuery,
  type PriceHistoryQuery,
  type PriceListDto,
  type Principal,
  type PublishPriceRequest,
  type PublishVolumeDiscountRequest,
  type VolumeDiscountQuery,
  type SetModelMarginRequest,
  type UnitPrices,
  type WithdrawPriceRequest,
} from '@muxai/contracts';
import {
  asSession,
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { toPage } from '../database.ts';
import {
  PricingService,
  toUnitPrices,
  type PriceList,
  type PriceRow,
} from '../pricing/pricing.service.ts';
import { VolumeDiscountsService } from '../pricing/volume-discounts.service.ts';
import { BillingSettingsService } from '../settings.service.ts';

@RequireOperator()
@Controller('api/admin/pricing')
export class AdminPricingController {
  constructor(
    private readonly pricing: PricingService,
    private readonly discounts: VolumeDiscountsService,
    private readonly settings: BillingSettingsService,
  ) {}

  @Get('current')
  async current(@Query(new ZodPipe(currentPricesQuerySchema)) query: CurrentPricesQuery) {
    return { data: await this.toDtos(await this.pricing.current(listOf(query))) };
  }

  @Get('history')
  async history(@Query(new ZodPipe(priceHistoryQuerySchema)) query: PriceHistoryQuery) {
    const page = toPage(
      await this.pricing.history(query, query),
      query.limit,
      (version) => version,
    );
    const rows = page.data.flatMap(({ entries, ...priceVersion }) =>
      entries
        .filter((entry) => !query.modelId || entry.modelId === query.modelId)
        .map((entry) => ({ ...entry, priceVersion })),
    );
    return { data: await this.toDtos(rows), nextCursor: page.nextCursor };
  }

  @RequireSecondFactor()
  @Post()
  async publish(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(publishPriceRequestSchema)) body: PublishPriceRequest,
  ) {
    const list = listOf(body);
    const { priceVersionId } = await this.pricing.publish(asSession(principal), list, {
      modelId: body.modelId,
      prices: parsePrices(body.prices),
      targetMarginBps: body.targetMarginBps ?? null,
      ...(body.effectiveAt ? { effectiveAt: new Date(body.effectiveAt) } : {}),
      ...(body.note ? { note: body.note } : {}),
      ...(body.overrideMinimumPrice ? { overrideMinimumPrice: true } : {}),
    });
    return { data: await this.toDto(await this.pricing.getVersion(priceVersionId, body.modelId)) };
  }

  @RequireSecondFactor()
  @HttpCode(200)
  @Post('withdraw')
  async withdraw(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(withdrawPriceRequestSchema)) body: WithdrawPriceRequest,
  ) {
    const row = await this.pricing.withdraw(
      asSession(principal),
      listOf(body),
      body.modelId,
      body.note,
    );
    return { data: await this.toDto(row) };
  }

  @RequireSecondFactor()
  @Put('models/:modelId/margin')
  async setMargin(
    @CurrentPrincipal() principal: Principal,
    @Param('modelId') modelId: string,
    @Body(new OperatorTextPipe(setModelMarginRequestSchema)) body: SetModelMarginRequest,
  ) {
    const row = await this.pricing.setModelMargin(
      asSession(principal),
      modelId,
      body.targetMarginBps,
      {
        ...(body.note ? { note: body.note } : {}),
        ...(body.overrideMinimumPrice ? { overrideMinimumPrice: true } : {}),
      },
    );
    return { data: await this.toDto(row) };
  }

  @Get('volume-discounts')
  async volumeDiscounts(@Query(new ZodPipe(volumeDiscountQuerySchema)) query: VolumeDiscountQuery) {
    return { data: await this.discounts.get(query.workspaceId ?? null) };
  }

  @RequireSecondFactor()
  @Post('volume-discounts')
  async publishVolumeDiscounts(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(publishVolumeDiscountRequestSchema))
    body: PublishVolumeDiscountRequest,
  ) {
    return {
      data: await this.pricing.publishDiscounts(asSession(principal), {
        workspaceId: body.workspaceId,
        tiers: body.tiers.map((tier) => ({
          minMonthlySpend: parseNanoUsd(tier.minMonthlySpend),
          discountBps: tier.discountBps,
        })),
        ...(body.note ? { note: body.note } : {}),
        ...(body.overrideMinimumPrice ? { overrideMinimumPrice: true } : {}),
      }),
    };
  }

  private async toDto(row: PriceRow): Promise<AdminPriceDto> {
    const [dto] = await this.toDtos([row]);
    if (!dto) throw new Error('price mapping failed');
    return dto;
  }

  private async toDtos(rows: PriceRow[]): Promise<AdminPriceDto[]> {
    const modelIds = [...new Set(rows.map((row) => row.modelId))];
    const [settings, current] = await Promise.all([
      this.settings.get(),
      this.pricing.current({ scope: 'PUBLIC' }, modelIds),
    ]);
    const inherited = new Map(
      current.filter((row) => !row.withdrawn).map((row) => [row.modelId, row.targetMarginBps]),
    );
    return rows.map((row) => ({
      priceVersionId: row.priceVersionId,
      modelId: row.modelId,
      scope: row.priceVersion.scope,
      workspaceId: row.priceVersion.scopeWorkspaceId,
      prices: formatPrices(toUnitPrices(row)),
      targetMarginBps: row.targetMarginBps,
      effectiveMarginBps:
        row.targetMarginBps ??
        (row.priceVersion.scope === 'PUBLIC' ? null : inherited.get(row.modelId)) ??
        settings.defaultTargetMarginBps,
      withdrawn: row.withdrawn,
      effectiveAt: row.priceVersion.effectiveAt.toISOString(),
      createdAt: row.priceVersion.createdAt.toISOString(),
      createdByUserId: row.priceVersion.createdByUserId,
      note: row.priceVersion.note,
    }));
  }
}

function listOf(target: {
  scope: PriceList['scope'];
  workspaceId?: string | null | undefined;
}): PriceList {
  if (target.scope === 'PUBLIC') return { scope: 'PUBLIC' };
  if (!target.workspaceId) throw AppError.badRequest('VALIDATION_ERROR', 'workspaceId is required');
  return { scope: target.scope, workspaceId: target.workspaceId };
}

function parsePrices(dto: PriceListDto): UnitPrices {
  const {
    input,
    cachedInput,
    cacheWrite,
    output,
    perImage,
    perAudioSecond,
    perVideoSecond,
    perRequest,
  } = dto;
  return {
    input: parseNanoUsd(input),
    cachedInput: parseNanoUsd(cachedInput),
    cacheWrite: parseNanoUsd(cacheWrite),
    output: parseNanoUsd(output),
    ...(perImage === undefined ? {} : { perImage: parseNanoUsd(perImage) }),
    ...(perAudioSecond === undefined ? {} : { perAudioSecond: parseNanoUsd(perAudioSecond) }),
    ...(perVideoSecond === undefined ? {} : { perVideoSecond: parseNanoUsd(perVideoSecond) }),
    ...(perRequest === undefined ? {} : { perRequest: parseNanoUsd(perRequest) }),
  };
}

function formatPrices(prices: UnitPrices): PriceListDto {
  const entries = Object.entries(prices) as [keyof UnitPrices, bigint][];
  return Object.fromEntries(
    entries.map(([key, value]) => [key, formatNanoUsd(value)]),
  ) as PriceListDto;
}
