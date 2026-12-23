import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  confirmBalanceSchema,
  createCreditPurchaseSchema,
  createModelSchema,
  createProviderSchema,
  createRouteCostSchema,
  createRouteSchema,
  healthHistoryQuerySchema,
  pageQuerySchema,
  routeUsageQuerySchema,
  routingSettingsSchema,
  setCredentialsSchema,
  updateModelSchema,
  updateProviderSchema,
  updateRouteSchema,
} from '@muxai/contracts';
import type {
  AdminModelDto,
  AdminRouteDto,
  ApiData,
  ApiPage,
  ConfirmBalance,
  CreateCreditPurchase,
  CreateModel,
  CreateProvider,
  CreateRoute,
  CreateRouteCost,
  GatewayHealthDto,
  HealthHistoryQuery,
  PageQuery,
  Principal,
  ProviderCheckDto,
  ProviderCreditEntryDto,
  ProviderDto,
  ProviderHealthHistoryDto,
  ProviderKindDto,
  RouteCostDto,
  RouteUsageDto,
  RouteUsageQuery,
  RoutingSettingsDto,
  SetCredentials,
  UpdateModel,
  UpdateProvider,
  UpdateRoute,
} from '@muxai/contracts';
import { CurrentPrincipal, RequireOperator } from '../../../common/auth/decorators.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PROVIDER_KIND_LIST } from '../provider-kinds.ts';
import { RoutingSettingsService } from '../routing-settings.service.ts';
import { CatalogAdminService } from './catalog-admin.service.ts';
import { MonitoringService } from './monitoring.service.ts';
import { ProviderHealthService } from './provider-health.service.ts';
import { ProvidersService } from './providers.service.ts';

/** Suppliers. No response carries a credential. */
@RequireOperator()
@Controller('api/admin')
export class ProvidersController {
  constructor(
    private readonly providers: ProvidersService,
    private readonly health: ProviderHealthService,
  ) {}

  @Get('provider-kinds')
  kinds(): ApiData<ProviderKindDto[]> {
    return { data: [...PROVIDER_KIND_LIST] };
  }

  @Get('providers')
  async list(): Promise<ApiData<ProviderDto[]>> {
    return { data: await this.providers.list() };
  }

  @Post('providers')
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createProviderSchema)) input: CreateProvider,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.create(principal, input) };
  }

  @Get('providers/:id')
  async get(@Param('id') id: string): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.get(id) };
  }

  @Patch('providers/:id')
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateProviderSchema)) input: UpdateProvider,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.update(principal, id, input) };
  }

  @Put('providers/:id/credentials')
  async setCredentials(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(setCredentialsSchema)) input: SetCredentials,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.setCredentials(principal, id, input) };
  }

  @Delete('providers/:id/credentials')
  async removeCredentials(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.removeCredentials(principal, id) };
  }

  @Post('providers/:id/check')
  @HttpCode(200)
  async check(@Param('id') id: string): Promise<ApiData<ProviderCheckDto>> {
    return { data: await this.providers.check(id) };
  }

  @Get('providers/:id/health-history')
  async healthHistory(
    @Param('id') id: string,
    @Query(new ZodPipe(healthHistoryQuerySchema)) query: HealthHistoryQuery,
  ): Promise<ApiData<ProviderHealthHistoryDto>> {
    return { data: await this.health.history(id, query.hours) };
  }

  @Get('providers/:id/credit-entries')
  creditEntries(
    @Param('id') id: string,
    @Query(new ZodPipe(pageQuerySchema)) page: PageQuery,
  ): Promise<ApiPage<ProviderCreditEntryDto>> {
    return this.providers.creditEntries(id, page);
  }

  @Post('providers/:id/credit-purchases')
  async addPurchase(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(createCreditPurchaseSchema)) input: CreateCreditPurchase,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.addPurchase(principal, id, input) };
  }

  @Post('providers/:id/confirmed-balances')
  async confirmBalance(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(confirmBalanceSchema)) input: ConfirmBalance,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.confirmBalance(principal, id, input) };
  }
}

@RequireOperator()
@Controller('api/admin')
export class CatalogAdminController {
  constructor(
    private readonly catalog: CatalogAdminService,
    private readonly routing: RoutingSettingsService,
    private readonly monitoring: MonitoringService,
  ) {}

  @Get('models')
  async models(): Promise<ApiData<AdminModelDto[]>> {
    return { data: await this.catalog.listModels() };
  }

  @Post('models')
  async createModel(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createModelSchema)) input: CreateModel,
  ): Promise<ApiData<AdminModelDto>> {
    return { data: await this.catalog.createModel(principal, input) };
  }

  @Patch('models/:id')
  async updateModel(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateModelSchema)) input: UpdateModel,
  ): Promise<ApiData<AdminModelDto>> {
    return { data: await this.catalog.updateModel(principal, id, input) };
  }

  @Post('routes')
  async createRoute(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(createRouteSchema)) input: CreateRoute,
  ): Promise<ApiData<AdminRouteDto>> {
    return { data: await this.catalog.createRoute(principal, input) };
  }

  @Patch('routes/:id')
  async updateRoute(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(updateRouteSchema)) input: UpdateRoute,
  ): Promise<ApiData<AdminRouteDto>> {
    return { data: await this.catalog.updateRoute(principal, id, input) };
  }

  @Get('routes/:id/costs')
  async costs(@Param('id') id: string): Promise<ApiData<RouteCostDto[]>> {
    return { data: await this.catalog.listCosts(id) };
  }

  @Post('routes/:id/costs')
  async addCost(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(createRouteCostSchema)) input: CreateRouteCost,
  ): Promise<ApiData<RouteCostDto>> {
    return { data: await this.catalog.addCost(principal, id, input) };
  }

  @Get('routing')
  async getRouting(): Promise<ApiData<RoutingSettingsDto>> {
    return { data: await this.routing.get() };
  }

  @Put('routing')
  async setRouting(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(routingSettingsSchema)) input: RoutingSettingsDto,
  ): Promise<ApiData<RoutingSettingsDto>> {
    return { data: await this.routing.set(principal, input) };
  }

  @Get('gateway/health')
  async health(): Promise<ApiData<GatewayHealthDto>> {
    return { data: await this.monitoring.health() };
  }

  @Get('gateway/route-usage')
  async routeUsage(
    @Query(new ZodPipe(routeUsageQuerySchema)) query: RouteUsageQuery,
  ): Promise<ApiData<RouteUsageDto[]>> {
    return { data: await this.monitoring.routeUsage(query.days) };
  }
}
