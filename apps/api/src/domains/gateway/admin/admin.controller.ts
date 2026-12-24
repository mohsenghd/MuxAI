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
  AppError,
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
  SupplierBalanceReadDto,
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
import {
  CurrentPrincipal,
  RequireOperator,
  RequireSecondFactor,
} from '../../../common/auth/decorators.ts';
import { OperatorTextPipe } from '../../../common/http/operator-text.pipe.ts';
import { ZodPipe } from '../../../common/http/zod.pipe.ts';
import { PROVIDER_KIND_LIST } from '../provider-kinds.ts';
import { RoutingSettingsService } from '../routing-settings.service.ts';
import { CatalogAdminService } from './catalog-admin.service.ts';
import { MonitoringService } from './monitoring.service.ts';
import { ProviderHealthService } from './provider-health.service.ts';
import { ProvidersService } from './providers.service.ts';

/** An address is never stored with a secret in it either; its refusal has a name of its own. */
class ProviderPipe<T> extends OperatorTextPipe<T> {
  override transform(value: unknown): T {
    try {
      return super.transform(value);
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === 'SECRET_NOT_ALLOWED' &&
        error.details?.field === 'baseUrl'
      ) {
        throw AppError.badRequest(
          'DESTINATION_NOT_ALLOWED',
          'This address cannot be used as a provider.',
          { reason: 'upstream URL must not contain credentials' },
        );
      }
      throw error;
    }
  }
}

const fieldOf = (body: unknown, name: keyof UpdateProvider): unknown =>
  (body as Partial<Record<string, unknown>> | null | undefined)?.[name];

/**
 * Switching off has to work at once; whatever is not exactly that starts something again that an
 * operator stopped.
 */
const switchesOn = (body: unknown): boolean =>
  ![undefined, false].includes(fieldOf(body, 'enabled') as boolean | undefined);

/**
 * Options decide under which project or region the stored key is used, and whether a provider
 * counts as configured without one.
 */
const changesRoute = (body: unknown): boolean =>
  switchesOn(body) || fieldOf(body, 'options') !== undefined;

/**
 * Another origin drops the stored key and decides where the next one is sent; the supply type and
 * the agreement decide under which terms its capacity is used.
 */
const changesProvider = (body: unknown): boolean =>
  changesRoute(body) ||
  (['baseUrl', 'supplyType', 'supplyAgreementId'] as const).some(
    (name) => fieldOf(body, name) !== undefined,
  );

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
    @Body(new ProviderPipe(createProviderSchema)) input: CreateProvider,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.create(principal, input) };
  }

  @Get('providers/:id')
  async get(@Param('id') id: string): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.get(id) };
  }

  @Patch('providers/:id')
  @RequireSecondFactor(changesProvider)
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ProviderPipe(updateProviderSchema)) input: UpdateProvider,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.update(principal, id, input) };
  }

  @Put('providers/:id/credentials')
  @RequireSecondFactor()
  async setCredentials(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new ZodPipe(setCredentialsSchema)) input: SetCredentials,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.setCredentials(principal, id, input) };
  }

  @Delete('providers/:id/credentials')
  @RequireSecondFactor()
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

  /** One free call to the supplier; nothing is stored. */
  @Post('providers/:id/supplier-balance')
  @HttpCode(200)
  async supplierBalance(@Param('id') id: string): Promise<ApiData<SupplierBalanceReadDto>> {
    return { data: await this.providers.supplierBalance(id) };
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
  @RequireSecondFactor()
  async addPurchase(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(createCreditPurchaseSchema)) input: CreateCreditPurchase,
  ): Promise<ApiData<ProviderDto>> {
    return { data: await this.providers.addPurchase(principal, id, input) };
  }

  @Post('providers/:id/confirmed-balances')
  @RequireSecondFactor()
  async confirmBalance(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(confirmBalanceSchema)) input: ConfirmBalance,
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
    @Body(new OperatorTextPipe(createModelSchema)) input: CreateModel,
  ): Promise<ApiData<AdminModelDto>> {
    return { data: await this.catalog.createModel(principal, input) };
  }

  @Patch('models/:id')
  @RequireSecondFactor(switchesOn)
  async updateModel(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateModelSchema)) input: UpdateModel,
  ): Promise<ApiData<AdminModelDto>> {
    return { data: await this.catalog.updateModel(principal, id, input) };
  }

  @Post('routes')
  async createRoute(
    @CurrentPrincipal() principal: Principal,
    @Body(new OperatorTextPipe(createRouteSchema)) input: CreateRoute,
  ): Promise<ApiData<AdminRouteDto>> {
    return { data: await this.catalog.createRoute(principal, input) };
  }

  @Patch('routes/:id')
  @RequireSecondFactor(changesRoute)
  async updateRoute(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(updateRouteSchema)) input: UpdateRoute,
  ): Promise<ApiData<AdminRouteDto>> {
    return { data: await this.catalog.updateRoute(principal, id, input) };
  }

  @Get('routes/:id/costs')
  async costs(@Param('id') id: string): Promise<ApiData<RouteCostDto[]>> {
    return { data: await this.catalog.listCosts(id) };
  }

  @Post('routes/:id/costs')
  @RequireSecondFactor()
  async addCost(
    @CurrentPrincipal() principal: Principal,
    @Param('id') id: string,
    @Body(new OperatorTextPipe(createRouteCostSchema)) input: CreateRouteCost,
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
    @Body(new OperatorTextPipe(routingSettingsSchema)) input: RoutingSettingsDto,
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
