import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  archiveOverflowCapSchema,
  CLOCK,
  confirmSellerStopSchema,
  createOverflowCapSchema,
  lowerOverflowCapSchema,
  overflowCapQuerySchema,
  pageQuerySchema,
  setBalanceThresholdsSchema,
  updateOverflowCapSchema,
  withdrawSellerStopSchema,
} from '@muxai/contracts';
import type {
  ApiData,
  ApiPage,
  ArchiveOverflowCap,
  BalanceThresholdDto,
  Clock,
  ConfirmSellerStop,
  CreateOverflowCap,
  LowerOverflowCap,
  OverflowCapDto,
  OverflowCapQuery,
  PageQuery,
  Principal,
  SellerStopConfirmationDto,
  SetBalanceThresholds,
  SupplyOverageDto,
  UpdateOverflowCap,
  WithdrawSellerStop,
} from '@muxai/contracts';
import {
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { AuthorsService } from './authors.service.ts';
import { BalanceThresholdsService } from './balance-thresholds.service.ts';
import { confirmationDto } from './capacity.dto.ts';
import { OverageViewService } from './overage-view.service.ts';
import { OverflowCapsService } from './overflow-caps.service.ts';
import { paging, toPage } from './paging.ts';
import { SellerStopsService } from './seller-stops.service.ts';

/**
 * What stands between a prepaid amount and an unplanned bill. Whatever lets more be spent asks for
 * the second factor; withdrawing a confirmation and lowering a cap work at once.
 */
@RequireOperator()
@Controller('api/admin/supply')
export class SupplyOverageController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly views: OverageViewService,
    private readonly stops: SellerStopsService,
    private readonly caps: OverflowCapsService,
    private readonly thresholds: BalanceThresholdsService,
    private readonly authors: AuthorsService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get('accounts/:id/overage')
  async overage(@Param('id') accountId: string): Promise<ApiData<SupplyOverageDto>> {
    return { data: await this.views.of(accountId) };
  }

  @Get('accounts/:id/overage/confirmations')
  async confirmations(
    @Param('id') accountId: string,
    @Query(new ZodPipe(pageQuerySchema)) query: PageQuery,
  ): Promise<ApiPage<SellerStopConfirmationDto>> {
    const { client } = this.prisma;
    const rows = await client.supplyOverageControl.findMany({
      where: { accountId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...paging(query),
    });
    const newest = new Map((await this.views.newest(accountId)).map(({ kind, id }) => [kind, id]));
    const authorOf = await this.authors.of(rows.map((row) => row.createdByUserId));
    const now = this.clock.now();
    return toPage(rows, query.limit, (row) =>
      confirmationDto(row, newest.get(row.kind), authorOf(row.createdByUserId)!, now),
    );
  }

  @RequireSecondFactor()
  @Post('accounts/:id/overage/confirmations')
  async confirm(
    @CurrentPrincipal() principal: Principal,
    @Param('id') accountId: string,
    @Body(new OperatorTextPipe(confirmSellerStopSchema)) input: ConfirmSellerStop,
  ): Promise<ApiData<SellerStopConfirmationDto>> {
    return { data: await this.stops.confirm(principal, accountId, input) };
  }

  @Post('accounts/:id/overage/withdraw')
  @HttpCode(200)
  async withdraw(
    @CurrentPrincipal() principal: Principal,
    @Param('id') accountId: string,
    @Body(new OperatorTextPipe(withdrawSellerStopSchema)) input: WithdrawSellerStop,
  ): Promise<ApiData<SellerStopConfirmationDto>> {
    return { data: await this.stops.withdraw(principal, accountId, input) };
  }

  @Put('accounts/:id/balance-thresholds')
  async setThresholds(
    @CurrentPrincipal() principal: Principal,
    @Param('id') accountId: string,
    @Body(new OperatorTextPipe(setBalanceThresholdsSchema)) input: SetBalanceThresholds,
  ): Promise<ApiData<BalanceThresholdDto[]>> {
    return { data: await this.thresholds.set(principal, accountId, input) };
  }

  @Get('overflow-caps')
  listCaps(
    @Query(new ZodPipe(overflowCapQuerySchema)) query: OverflowCapQuery,
  ): Promise<ApiPage<OverflowCapDto>> {
    return this.views.caps(query);
  }

  @RequireSecondFactor()
  @Post('overflow-caps')
  async createCap(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createOverflowCapSchema)) input: CreateOverflowCap,
  ): Promise<ApiData<OverflowCapDto>> {
    return { data: await this.caps.create(principal, input) };
  }

  @RequireSecondFactor()
  @Patch('overflow-caps/:id')
  async updateCap(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateOverflowCapSchema)) input: UpdateOverflowCap,
  ): Promise<ApiData<OverflowCapDto>> {
    return { data: await this.caps.update(principal, id, input) };
  }

  @Post('overflow-caps/:id/lower')
  @HttpCode(200)
  async lowerCap(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(lowerOverflowCapSchema)) input: LowerOverflowCap,
  ): Promise<ApiData<OverflowCapDto>> {
    return { data: await this.caps.lower(principal, id, input) };
  }

  /** Without it only the agreement's own figure limits the overflow. */
  @RequireSecondFactor()
  @Post('overflow-caps/:id/archive')
  @HttpCode(200)
  async archiveCap(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(archiveOverflowCapSchema)) { reason }: ArchiveOverflowCap,
  ): Promise<ApiData<OverflowCapDto>> {
    return { data: await this.caps.archive(principal, id, reason) };
  }
}
